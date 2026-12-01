'use strict';

const assert = require('node:assert/strict');
const { realpathSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname, basename } = require('node:path');
const { AppDb } = require('../../dist/store/db');
const { ChatAccessStore, canonicalDestination } = require('../../dist/store/chatAccess');

async function test() {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, 'browser-chat-access-'));
  const file = join(directory, 'browser-chat.sqlite');
  let db;
  try {
    db = await new AppDb(file).open();
    let access = new ChatAccessStore(db);
    assert.deepEqual(access.files('alpha'), []);
    assert.deepEqual(access.getToolGrants('alpha'), []);
    assert.deepEqual(access.getDestinations('alpha'), []);
    assert.equal(access.owner('legacy-upload.md'), undefined);

    access.claimFile('alpha', 'minutes.md');
    access.claimFile('alpha', 'minutes.md');
    access.claimFile('beta', 'second.md');
    assert.deepEqual(access.files('alpha'), ['minutes.md']);
    assert.deepEqual(access.files('beta'), ['second.md']);
    assert.equal(access.owner('minutes.md'), 'alpha');
    assert.throws(() => access.claimFile('beta', 'minutes.md'), /another conversation/);
    assert.throws(() => access.forgetFile('beta', 'minutes.md'), /outside/);
    for (const bad of ['../minutes.md', 'folder\\minutes.md', '.', 'minutes.md:stream']) {
      assert.throws(() => access.claimFile('alpha', bad));
    }
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.throws(() => access.claimFile('beta', 'MINUTES.md'), /alias/);
    }

    const route = 'https://example.invalid/v1/search?q=atl%20as';
    assert.equal(canonicalDestination('HTTPS://EXAMPLE.INVALID:443/v1/search?q=atl%20as#bookmark'), route);
    access.setDestinations('alpha', [route, route + '#two']);
    access.setDestinations('beta', ['http://localhost:5050/v1/extract']);
    assert.deepEqual(access.getDestinations('alpha'), [route]);
    for (const ungranted of [route + '&page=2', 'https://example.invalid/', 'https://example.invalid/v2/search?q=atl%20as']) {
      assert.ok(!access.getDestinations('alpha').includes(canonicalDestination(ungranted)));
    }
    for (const bad of ['file:///private.txt', '/local', 'https://account:dummy@example.invalid/', 'https://example.invalid/?access_token=dummy', 'https:\\\\example.invalid']) {
      assert.throws(() => access.setDestinations('alpha', [route, bad]));
      assert.deepEqual(access.getDestinations('alpha'), [route]);
    }

    const first = 'mcp__archive__read @ account-A/version-1';
    const rotated = 'mcp__archive__read @ account-B/version-2';
    access.setToolGrants('alpha', [first, first]);
    access.setToolGrants('beta', [rotated]);
    assert.deepEqual(access.getToolGrants('alpha'), [first]);
    assert.throws(() => access.setToolGrants('alpha', [first, null]));
    assert.deepEqual(access.getToolGrants('alpha'), [first]);
    await db.close();

    db = await new AppDb(file).open();
    access = new ChatAccessStore(db);
    assert.equal(access.owner('minutes.md'), 'alpha');
    assert.deepEqual(access.getDestinations('alpha'), [route]);
    assert.deepEqual(access.getToolGrants('alpha'), [first]);
    access.setToolGrants('alpha', []);
    assert.deepEqual(access.getToolGrants('alpha'), []);
    assert.deepEqual(access.getToolGrants('beta'), [rotated]);
    for (const corrupt of ['{', '{"tools":["anything"]}', '["allowed",false]']) {
      db.run("UPDATE meta SET value = ? WHERE key = 'chat-access:v1:tools:alpha'", [corrupt]);
      assert.throws(() => access.getToolGrants('alpha'), /Invalid stored/);
      assert.deepEqual(access.getToolGrants('beta'), [rotated]);
    }
    access.setToolGrants('alpha', [first]);
    db.run("UPDATE meta SET value = ? WHERE key = 'chat-access:v1:destinations:alpha'", ['["file:///private.txt"]']);
    assert.throws(() => access.getDestinations('alpha'), /Invalid stored/);
    access.setDestinations('alpha', [route]);

    access.forgetFile('beta', 'second.md');
    assert.equal(access.owner('second.md'), undefined);
    access.dropConversation('alpha');
    access.dropConversation('alpha');
    assert.deepEqual(access.getToolGrants('alpha'), []);
    assert.deepEqual(access.getDestinations('alpha'), []);
    assert.deepEqual(access.files('alpha'), []);
    assert.equal(access.owner('minutes.md'), 'alpha');
    assert.throws(() => access.claimFile('beta', 'minutes.md'), /another conversation/);
    assert.throws(() => access.claimFile('alpha', 'new.md'), /retired/);
    assert.throws(() => access.setToolGrants('alpha', [first]), /retired/);
    assert.deepEqual(access.getToolGrants('beta'), [rotated]);
    assert.deepEqual(access.getDestinations('beta'), ['http://localhost:5050/v1/extract']);
    assert.equal(db.get("SELECT value FROM meta WHERE key = 'schema_version'").value, '2');
    await db.close();
    db = await new AppDb(file).open();
    access = new ChatAccessStore(db);
    assert.deepEqual(access.files('alpha'), []);
    assert.equal(access.owner('minutes.md'), 'alpha');
    console.log('Chat access passed: ownership, standing grants, full destinations, revocation, corrupt data, retirement and restart.');
  } finally {
    if (db) await db.close();
    const actual = realpathSync(directory);
    assert.equal(dirname(actual), parent);
    assert.equal(basename(actual), basename(directory));
    rmSync(actual, { recursive: true });
  }
}

test().catch(error => { console.error(error); process.exitCode = 1; });
