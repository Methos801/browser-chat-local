'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { AppDb } = require('../../dist/store/db');
const { SettingsStore } = require('../../dist/store/settings');
const { resolveChatTimeout, parseChatTimeoutSeconds, MAX_CHAT_TIMEOUT_MS } = require('../../dist/services/chatTimeout');
const { createLegacyProfile } = require('./legacy-profile.cjs');

test('the Chat seconds field preserves each millisecond around the four-minute boundary', () => {
  for (const [seconds, ms] of [['.001', 1], ['239.999', 239999], ['240', 240000], ['240.001', 240001], ['3600', 3600000], ['2147483.647', MAX_CHAT_TIMEOUT_MS]]) {
    assert.equal(parseChatTimeoutSeconds(seconds), ms);
  }
  for (const invalid of ['', '0', '-1', '2e3', '240.0001', '2147483.648']) {
    assert.equal(parseChatTimeoutSeconds(invalid), undefined);
  }
});

test('new profiles save Wait until stopped and existing profiles can keep inheriting limits', async t => {
  const profile = createLegacyProfile();
  const freshPath = path.join(profile.directory, 'new-profile.sqlite');
  let db = await new AppDb(freshPath).open();
  t.after(async () => {
    try { await db.close(); } finally { profile.cleanup(); }
  });
  const settings = new SettingsStore(db);
  assert.equal(settings.get().chatTimeoutMs, 0);
  assert.deepEqual(resolveChatTimeout(settings.get(), 240001), { timeoutMs: 0, source: 'chat' });
  await db.close();
  db = await new AppDb(freshPath).open();
  assert.equal(new SettingsStore(db).get().chatTimeoutMs, 0);

  db.run("DELETE FROM skills WHERE name='settings'");
  await db.close();
  db = await new AppDb(freshPath).open();
  assert.equal(new SettingsStore(db).get().chatTimeoutMs, undefined);
  assert.deepEqual(resolveChatTimeout(new SettingsStore(db).get(), 240001), { timeoutMs: 240001, source: 'primary' });
});

test('scoped settings saves preserve other editor changes and Chat wait survives reopening', async t => {
  const profile = createLegacyProfile();
  let db = await new AppDb(profile.databasePath).open();
  t.after(async () => {
    try { await db.close(); } finally { profile.cleanup(); }
  });
  const general = new SettingsStore(db);
  const context = new SettingsStore(db);
  const generalOnOpen = general.get();

  context.update({ kind: 'chatWait', timeoutMs: 240001 });
  context.update({ kind: 'context', contextTokens: 2048 });
  general.update({ kind: 'general', limits: { maxToolIterations: generalOnOpen.maxToolIterations + 1 } });
  general.update({ kind: 'memory', memoryRecall: !generalOnOpen.memoryRecall });
  const saved = general.get();
  assert.equal(saved.contextTokens, 2048);
  assert.equal(saved.maxOutputTokens, generalOnOpen.maxOutputTokens);
  assert.equal(saved.maxToolIterations, generalOnOpen.maxToolIterations + 1);
  assert.equal(saved.memoryRecall, !generalOnOpen.memoryRecall);
  assert.deepEqual(resolveChatTimeout(saved), { timeoutMs: 240001, source: 'chat' });

  assert.throws(() => general.update({ kind: 'chatWait', timeoutMs: MAX_CHAT_TIMEOUT_MS + 1 }), /supported Chat wait time/);
  assert.throws(() => general.update({ kind: 'general', limits: { chatTimeoutMs: 1 } }), /Invalid General settings update/);
  assert.deepEqual(general.get(), saved);

  await db.close();
  db = await new AppDb(profile.databasePath).open();
  const reopened = new SettingsStore(db);
  assert.deepEqual(reopened.get(), saved);
  reopened.update({ kind: 'general', limits: { timeoutMs: 240000, timeoutConfigured: true } });
  assert.deepEqual(resolveChatTimeout(reopened.get(), 239999), { timeoutMs: 240001, source: 'chat' });

  reopened.update({ kind: 'chatWait', timeoutMs: null });
  assert.equal(Object.hasOwn(reopened.get(), 'chatTimeoutMs'), false);
  assert.deepEqual(resolveChatTimeout(reopened.get(), 239999), { timeoutMs: 239999, source: 'primary' });
  assert.deepEqual(resolveChatTimeout(reopened.get()), { timeoutMs: 240000, source: 'general' });
  reopened.update({ kind: 'chatWait', timeoutMs: 0 });

  await db.close();
  db = await new AppDb(profile.databasePath).open();
  assert.deepEqual(resolveChatTimeout(new SettingsStore(db).get(), 239999), { timeoutMs: 0, source: 'chat' });
});
