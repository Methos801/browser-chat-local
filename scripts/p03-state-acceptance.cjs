'use strict';

// P0.3 · G5/G12 · A06/A13. Node 24; build the Electron main process first.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createLegacyProfile, readLegacyRows, verifyLegacyProfile } = require('./fixtures/legacy-profile.cjs');
const baseline = require('./fixtures/legacy-profile-v1.json');
const { AppDb } = require('../dist/store/db');
const { ConversationStore } = require('../dist/store/conversations');
const { ContextStore } = require('../dist/store/context');
const { SettingsStore } = require('../dist/store/settings');
const { SecretStore } = require('../dist/store/secrets');
const { ConnectionManager } = require('../dist/store/connection');
const { SkillLibrary } = require('../dist/store/skillLibrary');
const { ChatAccessStore } = require('../dist/store/chatAccess');
const { McpManager } = require('../dist/agent/mcp');
const { ScratchPad } = require('../dist/services/scratchPad');
const { prepareContext } = require('../dist/agent/skills');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function verifyRefusedOpen(db, predicate) {
  try { await assert.rejects(db.open(), predicate); }
  finally { if (db.isOpen) await db.close(); }
}

// Check original row fields and encoded message strings, including unknown settings/vault data.
// Additional host metadata belongs to v2. Every baseline key other than the schema tag must survive.
function assertPhysicalRows(frozen, current) {
  for (const table of Object.keys(baseline.tableSha256)) {
    if (table === 'meta') {
      const lookup = new Map(current.meta.map(row => [row.key, row.value]));
      assert.equal(lookup.get('schema_version'), '2');
      for (const row of frozen.meta) {
        if (row.key !== 'schema_version') assert.equal(lookup.get(row.key), row.value, table + ' ' + row.key);
      }
    } else {
      assert.equal(current[table].length, frozen[table].length, table);
      frozen[table].forEach((row, index) => {
        for (const key of Object.keys(row)) assert.deepEqual(current[table][index][key], row[key], table + '.' + key);
      });
    }
  }
}

function assertCompanions(directory) {
  for (const [name, content] of Object.entries(baseline.files)) {
    assert.deepEqual(fs.readFileSync(path.join(directory, name)), Buffer.from(content), name);
  }
}

function physicalBranchRows(databasePath) {
  const physical = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tables = ['branch_heads', 'session_messages', 'branch_messages', 'branch_runs', 'branch_tasks'];
    return Object.fromEntries(tables.map(table => [table, physical.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
  } finally {
    physical.close();
  }
}

test('migration preserves all six physical v1 tables and three companion files across two reopens', async t => {
  const copy = createLegacyProfile();
  t.after(copy.cleanup);
  verifyLegacyProfile(copy.directory);
  const frozen = readLegacyRows(copy.databasePath);
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async () => { sent++; throw Error('Fixture has no network'); });
  let initialBranches;
  let initialRows;
  for (let pass = 0; pass < 3; pass++) {
    const db = await new AppDb(copy.databasePath).open();
    try {
      const history = new ConversationStore(db);
      const context = new ContextStore(db);
      const snapshots = {};
      for (const row of frozen.conversations) {
        const chat = history.get(row.id);
        assert.equal(chat.title, row.title);
        assert.equal(chat.connectionId, row.connection_id);
        assert.equal(chat.modelId, row.model_id);
        const rows = frozen.messages.filter(message => message.conversation_id === row.id);
        const messages = rows.map(r => JSON.parse(r.json));
        assert.deepEqual(history.load(row.id), messages);
        const snapshot = history.snapshot(row.id);
        assert.equal(snapshot.branches.length, 1);
        assert.deepEqual(snapshot.messages.map(entry => entry.message), messages);
        const transcript = db.all('SELECT position,message_id,role,json FROM branch_transcript WHERE session_id=? AND branch_id=? ORDER BY position',
          [row.id, snapshot.branchId]);
        assert.deepEqual(transcript, rows.map((message, index) => ({
          position: message.position, message_id: snapshot.messages[index].id, role: message.role, json: message.json,
        })), 'The v2 projection exposes each original JSON string, role and position unchanged');
        assert.equal(new Set(snapshot.messages.map(entry => entry.id)).size, messages.length);
        assert.ok(snapshot.messages.every(entry => typeof entry.id === 'string' && entry.id));
        snapshots[row.id] = snapshot;
        assert.deepEqual(new ChatAccessStore(db).files(row.id), []);
        if (chat.title === 'Atlas reference review') {
          const req = { conversationId: row.id, branchId: snapshot.branchId, connectionId: chat.connectionId, modelId: chat.modelId, messages };
          const applied = context.apply(req);
          assert.equal(applied.contextCompacted, undefined, 'Imported free-text recaps have no validated selection');
          assert.deepEqual(applied.messages, messages);
          const changed = [{ ...messages[0], content: 'Synthetic changed prefix' }, ...messages.slice(1)];
          assert.equal(context.apply({ ...req, messages: changed }).contextCompacted, undefined);
        }
      }
      if (initialBranches) assert.deepEqual(snapshots, initialBranches);
      initialBranches = snapshots;
      const secrets = new SecretStore(db);
      const routes = await new ConnectionManager({ db, secrets }).listConnections();
      assert.deepEqual(routes.map(route => route.id), frozen.connections.map(row => row.id));
      assert.equal(secrets.get('mcp:atlas-reference'), undefined);
      const settings = new SettingsStore(db);
      assert.deepEqual(settings.get(), JSON.parse(frozen.skills.find(row => row.name === 'settings').config_json));
      assert.deepEqual(settings.facts().map(fact => fact.text), frozen.facts.map(row => row.text));
      const library = new SkillLibrary(db);
      assert.equal(library.get('atlas-notes').enabled, true);
      assert.equal(library.get('web-research').enabled, false);
      const scratch = new ScratchPad(copy.directory);
      assert.deepEqual(scratch.list().map(file => file.name).sort(), ['minutes.md', 'unassigned.txt']);
      for (const file of scratch.list()) {
        assert.deepEqual(scratch.read(file.name), Buffer.from(baseline.files['scratch/' + file.name]));
      }
      const mcp = new McpManager(path.join(copy.directory, 'mcp.config.json'), { secrets });
      try { assert.deepEqual(await mcp.connectAll(), []); } finally { await mcp.close(); }
    } finally { await db.close(); }
    assertPhysicalRows(frozen, readLegacyRows(copy.databasePath));
    assertCompanions(copy.directory);
    const rows = physicalBranchRows(copy.databasePath);
    assert.equal(rows.branch_heads.length, frozen.conversations.length);
    assert.equal(rows.session_messages.length, frozen.messages.length);
    assert.equal(rows.branch_messages.length, frozen.messages.length);
    if (initialRows) assert.deepEqual(rows, initialRows);
    initialRows = rows;
  }
  const db = await new AppDb(copy.databasePath).open();
  try {
    const [first, second] = frozen.conversations.map(row => row.id);
    await t.test('legacy memory is visible in Settings and enters a model request only in its assigned scope', () => {
      const settings = new SettingsStore(db);
      const fact = frozen.facts[0];
      // The frozen user disabled recall. Explicitly re-enable it after all preservation comparisons.
      assert.equal(settings.get().memoryRecall, false);
      settings.save({ ...settings.get(), memoryRecall: true });
      const visible = id => settings.facts(['legacy', 'shared', id]).filter(item => item.id === fact.id).map(item => item.scope);
      const recalled = id => {
        const request = { conversationId: id, messages: [{ role: 'user', content: 'What units should I use?' }] };
        const prepared = prepareContext(request, settings.get(), settings);
        return prepared.messages.filter(message => message.role === 'system' && message.content.includes(fact.text)).length;
      };
      assert.deepEqual([visible(first), visible(second)], [['legacy'], ['legacy']]);
      assert.deepEqual([recalled(first), recalled(second)], [0, 0]);
      settings.assign(fact.id, first);
      assert.deepEqual([visible(first), visible(second)], [[first], []]);
      assert.deepEqual([recalled(first), recalled(second)], [1, 0]);
      settings.assign(fact.id, 'shared');
      assert.deepEqual([visible(first), visible(second)], [['shared'], ['shared']]);
      assert.deepEqual([recalled(first), recalled(second)], [1, 1]);
    });
    await t.test('a different session cannot address a branch checkpoint even with the identical transcript', async () => {
      const context = new ContextStore(db);
      const history = new ConversationStore(db);
      const branchId = history.snapshot(first).branchId;
      const foreignBranch = history.snapshot(second).branchId;
      const recap = 'Synthetic checkpoint visible only to its originating session.';
      const messages = [{ role: 'user', content: 'Sample preparation' }, { role: 'assistant', content: recap },
        { role: 'assistant', content: 'Optional draft not selected.' }, { role: 'user', content: 'Continue' }];
      const owner = { conversationId: first, branchId, messages };
      await context.compact(owner, async () => '{"keep":[1]}');
      const compacted = request => context.apply(request).contextCompacted === true;
      assert.equal(compacted(owner), true);
      assert.deepEqual(context.apply(owner).messages, [messages[0], messages[1], messages[3]]);
      assert.throws(() => history.snapshot(second, branchId));
      assert.equal(compacted({ ...owner, conversationId: second }), false);
      assert.equal(compacted({ ...owner, conversationId: second, branchId: foreignBranch }), false);
      context.clearBranch(second, branchId);
      assert.equal(compacted(owner), true);
    });
  } finally { await db.close(); }
  assert.equal(sent, 0);
});

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const turn = (head, clientSendId, forkAt) => ({
  branchId: head.branchId, expectedRevision: head.revision, clientSendId, ...(forkAt ? { forkAt } : {}),
});

test('head claims, duplicate sends, two sibling revisions and stale run completions preserve exact branches', async t => {
  const copy = createLegacyProfile();
  t.after(copy.cleanup);
  let db = await new AppDb(copy.databasePath).open();
  try {
    let history = new ConversationStore(db);
    const session = history.create('synthetic-model-connection', 'synthetic-model').id;
    const root = history.snapshot(session);
    const first = user('First question');
    // Electron has one main-process writer. Deliver two independent clients' commands in the same microtask turn.
    const contenders = ['first_client', 'second_client'].map(id => turn(root, id));
    const outcome = await Promise.allSettled(contenders.map(intent =>
      Promise.resolve().then(() => history.acceptTurn(session, intent, first))));
    assert.deepEqual(outcome.map(item => item.status).sort(), ['fulfilled', 'rejected']);
    const winner = outcome.findIndex(item => item.status === 'fulfilled');
    const accepted = outcome[winner].value;
    const original = accepted.branchId;
    const replay = history.acceptTurn(session, contenders[winner], first);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.runId, accepted.runId);
    assert.throws(() => history.acceptTurn(session, contenders[winner], user('Different intent')));
    assert.deepEqual(history.snapshot(session, original).messages.map(entry => entry.message), [first]);
    const firstAnswer = assistant('First answer');
    history.appendForRun(session, original, accepted.runId, firstAnswer);
    history.finishRun(session, original, accepted.runId, 'completed');
    assert.throws(() => history.appendForRun(session, original, accepted.runId, assistant('Late duplicate')));

    const second = user('Second question');
    const next = history.acceptTurn(session, turn(history.snapshot(session, original), 'next_client'), second);
    const beforeFork = history.snapshot(session, original);
    const forkPoint = beforeFork.messages.at(-1).id;
    const retry = history.acceptTurn(session, turn(beforeFork, 'retry_client', forkPoint), second);
    const revised = user('Edited second question');
    assert.throws(() => history.acceptTurn(session, turn(beforeFork, 'edit_client', forkPoint), revised));
    const refreshedParent = history.snapshot(session, original);
    const edit = history.acceptTurn(session, turn(refreshedParent, 'edit_client', forkPoint), revised);
    assert.equal(new Set([original, retry.branchId, edit.branchId]).size, 3);
    assert.throws(() => history.appendForRun(session, edit.branchId, next.runId, assistant('Wrong owner')));
    const completed = [
      [original, next.runId, second, assistant('Original answer after the fork')],
      [retry.branchId, retry.runId, second, assistant('Retry answer')],
      [edit.branchId, edit.runId, revised, assistant('Edited answer')],
    ];
    for (const [branchId, runId, , answer] of completed) {
      history.appendForRun(session, branchId, runId, answer);
      history.finishRun(session, branchId, runId, 'completed');
    }
    await db.flush();
    await db.close();
    db = await new AppDb(copy.databasePath).open();
    history = new ConversationStore(db);
    for (const [branchId, , question, answer] of completed) {
      const snapshot = history.snapshot(session, branchId);
      assert.deepEqual(snapshot.messages.map(entry => entry.message), [first, firstAnswer, question, answer]);
      assert.deepEqual(snapshot.messages.slice(0, 2).map(entry => entry.id), beforeFork.messages.slice(0, 2).map(entry => entry.id));
      assert.equal(snapshot.branches.length, 3);
      if (branchId !== original) {
        const sibling = snapshot.branches.find(branch => branch.id === branchId);
        assert.equal(sibling.parentId, original);
        assert.equal(sibling.forkMessageId, forkPoint);
      }
    }
    const beforeReplay = history.snapshot(session, original);
    assert.deepEqual(history.findSubmission(session, contenders[winner].clientSendId), {
      branchId: original, runId: accepted.runId,
    });
    assert.equal(history.findSubmission(session, contenders[1 - winner].clientSendId), undefined);
    assert.equal(history.findSubmission('different-session', contenders[winner].clientSendId), undefined);
    assert.equal(history.acceptTurn(session, contenders[winner], first).runId, accepted.runId);
    assert.deepEqual(history.snapshot(session, original), beforeReplay);
    const pendingIntent = turn(beforeReplay, 'interrupted_client');
    const pending = history.acceptTurn(session, pendingIntent, user('An interrupted turn'));
    await db.flush();
    await db.close();
    db = await new AppDb(copy.databasePath).open();
    history = new ConversationStore(db);
    assert.throws(() => history.appendForRun(session, original, pending.runId, assistant('Output after restart')));
    const beforeResume = history.snapshot(session, original);
    assert.equal(history.acceptTurn(session, pendingIntent, user('An interrupted turn')).runId, pending.runId);
    assert.deepEqual(history.snapshot(session, original), beforeResume);
    const resumed = history.acceptTurn(session, turn(beforeResume, 'resume_client'), user('Continue'));
    history.appendForRun(session, original, resumed.runId, assistant('Recovered'));
    history.finishRun(session, original, resumed.runId, 'completed');
    assert.equal(history.snapshot(session, original).messages.at(-1).message.content, 'Recovered');
  } finally {
    await db.close();
  }
});

for (const checkpoint of ['before-backup', 'stage-written', 'before-switch', 'after-switch', 'first-reopen']) {
  test('an interruption at ' + checkpoint + ' recovers one verified profile', async t => {
    const copy = createLegacyProfile();
    t.after(copy.cleanup);
    const frozen = readLegacyRows(copy.databasePath);
    let reached;
    const interrupted = new AppDb(copy.databasePath, {
      migrationCheckpoint(phase, paths) {
        if (phase !== checkpoint) return;
        reached = paths;
        throw Error('Controlled fixture interruption');
      },
    });
    await verifyRefusedOpen(interrupted);
    assert.ok(reached, 'The named switch stage must have executed');
    if (checkpoint === 'before-backup') {
      assert.equal(digest(fs.readFileSync(copy.databasePath)), baseline.databaseSha256);
    } else {
      assert.equal(digest(fs.readFileSync(path.join(reached.backupPath, 'browser-chat.sqlite'))), baseline.databaseSha256);
      verifyLegacyProfile(reached.backupPath);
    }
    let branchRows;
    for (let restart = 0; restart < 2; restart++) {
      const db = await new AppDb(copy.databasePath).open();
      await db.close();
      assertPhysicalRows(frozen, readLegacyRows(copy.databasePath));
      assertCompanions(copy.directory);
      const projected = physicalBranchRows(copy.databasePath);
      assert.equal(projected.branch_heads.length, frozen.conversations.length);
      assert.equal(projected.session_messages.length, frozen.messages.length);
      assert.equal(projected.branch_messages.length, frozen.messages.length);
      if (branchRows) assert.deepEqual(projected, branchRows);
      branchRows = projected;
    }
  });
}

test('same-size corruption of a staged database cannot replace the frozen profile', async t => {
  const copy = createLegacyProfile();
  t.after(copy.cleanup);
  const frozen = readLegacyRows(copy.databasePath);
  let changed = false;
  const db = new AppDb(copy.databasePath, {
    migrationCheckpoint(phase, paths) {
      if (phase !== 'stage-written') return;
      const bytes = fs.readFileSync(paths.stagePath);
      const originalSize = bytes.length;
      const title = bytes.indexOf(Buffer.from('Atlas reference review'));
      assert.ok(title >= 0, 'The staged candidate contains the frozen title');
      bytes[title] = 'a'.charCodeAt(0);
      fs.writeFileSync(paths.stagePath, bytes);
      assert.equal(fs.statSync(paths.stagePath).size, originalSize);
      const check = new DatabaseSync(paths.stagePath, { readOnly: true });
      try { assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); }
      finally { check.close(); }
      changed = true;
    },
  });
  await verifyRefusedOpen(db);
  assert.ok(changed);
  assert.equal(digest(fs.readFileSync(copy.databasePath)), baseline.databaseSha256);
  const repaired = await new AppDb(copy.databasePath).open();
  await repaired.close();
  assertPhysicalRows(frozen, readLegacyRows(copy.databasePath));
  assertCompanions(copy.directory);
});

test('a newer schema is retained verbatim on refused open and can be exported with its resources', async t => {
  const copy = createLegacyProfile();
  t.after(copy.cleanup);
  const exportParent = createLegacyProfile();
  t.after(exportParent.cleanup);
  const destination = path.join(exportParent.directory, 'recovery-export');
  const future = new DatabaseSync(copy.databasePath);
  try {
    future.prepare("UPDATE meta SET value = '127' WHERE key = 'schema_version'").run();
  } finally { future.close(); }
  const before = fs.readFileSync(copy.databasePath);
  const db = new AppDb(copy.databasePath);
  await verifyRefusedOpen(db, error => {
    assert.equal(error.name, 'ProfileRecoveryError');
    assert.equal(error.kind, 'future');
    error.exportTo(destination);
    return true;
  });
  assert.deepEqual(fs.readFileSync(copy.databasePath), before);
  assert.deepEqual(fs.readFileSync(path.join(destination, 'browser-chat.sqlite')), before);
  assertCompanions(copy.directory);
  assertCompanions(destination);
});
