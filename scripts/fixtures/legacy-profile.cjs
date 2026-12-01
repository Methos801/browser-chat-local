'use strict';

// Frozen synthetic v0.2.2 profile.
// Run directly under Node 24, or call createLegacyProfile() to test a migration.
// The expected v1 bytes remain independent of the application under test.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { gunzipSync } = require('node:zlib');
const fixture = require('./legacy-profile-v1.json');

const tableOrder = {
  meta: 'key',
  connections: 'id',
  conversations: 'id',
  messages: 'conversation_id, position',
  facts: 'id',
  skills: 'name',
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function createLegacyProfile() {
  const parent = fs.realpathSync(os.tmpdir());
  assert.ok(!parent.startsWith('\\\\'), 'Use a local temporary directory for the profile');
  const directory = fs.mkdtempSync(path.join(parent, 'browser-chat-legacy-'));
  const databasePath = path.join(directory, 'browser-chat.sqlite');
  function cleanup() {
    if (!fs.existsSync(directory)) return;
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), parent);
    assert.equal(path.basename(actual), path.basename(directory));
    fs.rmSync(actual, { recursive: true });
  }
  try {
    const bytes = gunzipSync(Buffer.from(fixture.databaseGzipBase64, 'base64'));
    assert.equal(sha256(bytes), fixture.databaseSha256, 'Frozen v1 database differs from capture');
    fs.writeFileSync(databasePath, bytes, { flag: 'wx', mode: 0o600 });
    fs.mkdirSync(path.join(directory, 'scratch'));
    for (const [name, content] of Object.entries(fixture.files)) {
      assert.match(name, /^(mcp\.config\.json|scratch\/[\w.-]+\.(md|txt))$/);
      fs.writeFileSync(path.join(directory, name), content, { flag: 'wx', mode: 0o600 });
    }
    return { directory, databasePath, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// Physical v1 rows include the original message JSON strings and encrypted vault
// bytes. A migration test can compare these to its new, version-specific read view.
function readLegacyRows(databasePath) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const rows = {};
    for (const [table, order] of Object.entries(tableOrder)) {
      rows[table] = db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
    }
    return rows;
  } finally {
    db.close();
  }
}

function verifyLegacyProfile(directory) {
  const rows = readLegacyRows(path.join(directory, 'browser-chat.sqlite'));
  for (const [table, digest] of Object.entries(fixture.tableSha256)) {
    assert.equal(sha256(JSON.stringify(rows[table])), digest, `Legacy ${table} rows changed`);
  }
  for (const [name, content] of Object.entries(fixture.files)) {
    assert.deepEqual(fs.readFileSync(path.join(directory, name)), Buffer.from(content), name);
  }
  const meta = Object.fromEntries(rows.meta.map(row => [row.key, row.value]));
  assert.equal(meta.schema_version, '1');
  const main = rows.conversations.find(row => row.title === 'Atlas reference review');
  assert.ok(main);
  const messages = rows.messages.filter(row => row.conversation_id === main.id).map(row => JSON.parse(row.json));
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant']);
  assert.equal(messages[0].images[0].mimeType, 'image/png');
  assert.equal(sha256(Buffer.from(messages[0].images[0].data, 'base64')), '5e3d382db4dd83d59aa5742793ad6b7903409e865c83bcbc54835049f043bc15');
  assert.deepEqual(messages[1].toolCalls.map(call => call.id), messages.slice(2, 4).map(message => message.toolCallId));
  const recap = JSON.parse(meta[`context:${main.id}`]);
  assert.equal(recap.cutoff, 5);
  const protectedMessages = messages.slice(0, recap.cutoff).map(({ role, content, images, toolCalls, toolResult, toolCallId }) =>
    ({ role, content, images, toolCalls, toolResult, toolCallId }));
  assert.equal(sha256(JSON.stringify(protectedMessages)), recap.prefixHash);
  assert.equal(meta['fixture:opaque-extension'], '{"retained":true}');
  assert.ok(meta['secret:mcp:atlas-reference']);
  assert.equal(rows.conversations.length, 2);
  assert.equal(rows.connections.length, 1);
  assert.equal(rows.facts.length, 1);
  return { tables: Object.fromEntries(Object.entries(rows).map(([table, values]) => [table, values.length])), conversationId: main.id };
}

module.exports = { createLegacyProfile, readLegacyRows, verifyLegacyProfile };

if (require.main === module) {
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--keep'), 'Usage: node scripts/fixtures/legacy-profile.cjs [--keep]');
  const profile = createLegacyProfile();
  let keep = false;
  try {
    const result = verifyLegacyProfile(profile.directory);
    console.log(`Legacy profile verified (${JSON.stringify(result.tables)}).`);
    if (process.argv.includes('--keep')) {
      keep = true;
      console.log(profile.directory);
    }
  } finally {
    if (!keep) profile.cleanup();
  }
}
