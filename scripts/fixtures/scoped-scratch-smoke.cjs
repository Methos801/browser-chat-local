'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ScratchPad } = require('../../dist/services/scratchPad');

async function test() {
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, 'browser-chat-scoped-scratch-'));
  const root = path.join(directory, 'scratch');
  const nativeFetch = global.fetch;
  try {
    const scratch = new ScratchPad(directory);
    const first = scratch.save('meeting notes.md', 'text/markdown', Buffer.from('selected'));
    const second = scratch.save('meeting notes.md', 'text/markdown', Buffer.from('sibling'));
    assert.equal(first.name, 'meeting_notes.md');
    assert.equal(second.name, 'meeting_notes_1.md');
    assert.deepEqual(scratch.list([]), []);
    assert.deepEqual(scratch.list([first.name, first.name]), [first]);
    assert.equal(scratch.read(first.name).toString(), 'selected');
    assert.equal(fs.statSync(first.path).nlink, 1);
    for (const name of ['../sibling.md', 'other\\sibling.md', 'NUL.txt', 'cost.md:alternate', '.hidden']) {
      assert.throws(() => scratch.read(name));
      assert.throws(() => scratch.save(name, 'text/plain', Buffer.from('ignored')));
    }

    const otherDirectory = path.join(directory, 'excluded');
    fs.mkdirSync(otherDirectory);
    const external = path.join(otherDirectory, 'outside.md');
    fs.writeFileSync(external, 'excluded');
    const hardLink = path.join(root, 'shared.md');
    fs.linkSync(external, hardLink);
    assert.deepEqual(scratch.list(['shared.md']), []);
    assert.throws(() => scratch.read('shared.md'), /unavailable/);
    assert.throws(() => scratch.delete('shared.md'), /unavailable/);
    assert.equal(scratch.save('shared.md', 'text/markdown', Buffer.from('owned')).name, 'shared_1.md');
    assert.equal(fs.readFileSync(external, 'utf8'), 'excluded');

    let symlinkSupported = true;
    const shortcut = path.join(root, 'shortcut.md');
    try { fs.symlinkSync(external, shortcut, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      symlinkSupported = false;
      console.log('Windows file-symlink fixture unavailable without link permission. Hard-link and directory-junction checks still run.');
    }
    if (symlinkSupported) {
      assert.deepEqual(scratch.list(['shortcut.md']), []);
      assert.throws(() => scratch.read('shortcut.md'), /unavailable/);
      assert.throws(() => scratch.delete('shortcut.md'), /unavailable/);
      assert.equal(fs.readFileSync(external, 'utf8'), 'excluded');
    }

    const large = path.join(root, 'large.txt');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 25 * 1024 * 1024 + 1);
    assert.throws(() => scratch.read('large.txt'), /byte limit/);
    assert.throws(() => scratch.save('large.bin', 'application/octet-stream', new Uint8Array(25 * 1024 * 1024 + 1)), /byte limit/);

    const origin = 'https://source.example.invalid/start';
    const target = 'https://result.example.invalid/meeting_notes.md';
    const calls = [];
    global.fetch = async url => {
      calls.push(url.href);
      if (url.href === origin) return new Response(null, { status: 302, headers: { location: target } });
      assert.equal(url.href, target);
      return new Response('downloaded');
    };
    await assert.rejects(scratch.fetchToScratch(origin, url => url === origin), /scope/);
    assert.deepEqual(calls, [origin]);
    const downloaded = await scratch.fetchToScratch(origin, url => url === origin || url === target);
    assert.equal(path.basename(downloaded), 'meeting_notes_2.md');
    assert.equal(scratch.read(first.name).toString(), 'selected');
    assert.equal(scratch.read(path.basename(downloaded)).toString(), 'downloaded');

    fs.mkdirSync(path.join(root, 'directory.md'));
    assert.throws(() => scratch.delete('directory.md'), /unavailable/);
    scratch.delete(first.name);
    assert.deepEqual(scratch.list([first.name]), []);
    scratch.delete(first.name);
    fs.renameSync(root, path.join(directory, 'old-scratch'));
    fs.symlinkSync(otherDirectory, root, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => scratch.list([]), /directory identity/);
    assert.throws(() => scratch.save('new.md', 'text/plain', Buffer.from('x')), /directory identity/);
    assert.deepEqual(fs.readdirSync(otherDirectory), ['outside.md']);
    console.log('Scoped scratch checks passed (exact selection, regular files, sizes, root identity, closure, and download collisions).');
  } finally {
    global.fetch = nativeFetch;
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), parent);
    assert.equal(path.basename(actual), path.basename(directory));
    fs.rmSync(actual, { recursive: true });
  }
}

test().catch(error => { console.error(error); process.exitCode = 1; });
