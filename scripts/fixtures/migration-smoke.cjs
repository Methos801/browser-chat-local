'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { AppDb, ProfileRecoveryError } = require('../../dist/store/db');
const { createLegacyProfile, verifyLegacyProfile } = require('./legacy-profile.cjs');

function profile(t) {
  const p = createLegacyProfile();
  t.after(p.cleanup);
  return p;
}

async function rejected(p, options = {}) {
  const db = new AppDb(p.databasePath, options);
  const error = await db.open().then(() => assert.fail('Expected recovery'), problem => problem);
  assert.ok(error instanceof ProfileRecoveryError);
  assert.equal(db.isOpen, false);
  await db.close();
  return error;
}

test('protected snapshot preserves nested files, empty directories and a referenced external config path', async t => {
  const p = profile(t), external = profile(t);
  fs.mkdirSync(path.join(p.directory, 'scratch', 'notes'));
  fs.mkdirSync(path.join(p.directory, 'scratch', 'empty'));
  fs.writeFileSync(path.join(p.directory, 'scratch', 'notes', 'source.bin'), Buffer.from([0, 1, 255]));
  const mcpConfigPath = path.join(external.directory, 'mcp.config.json');
  const originalConfig = fs.readFileSync(mcpConfigPath);
  let paths;
  const migrated = await new AppDb(p.databasePath, {
    mcpConfigPath,
    migrationCheckpoint(phase, current) { if (phase === 'backup-verified') paths = current; },
  }).open();
  await migrated.close();
  const snapshot = path.join(paths.backupPath, 'browser-chat.sqlite');
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(paths.backupPath), 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.config, { external: mcpConfigPath });
  assert.deepEqual(manifest.tables.map(it => it.name).sort(), ['connections','conversations','facts','messages','meta','skills']);
  assert.equal(fs.existsSync(path.join(paths.backupPath, 'mcp.config.json')), false);
  assert.deepEqual(fs.readFileSync(mcpConfigPath), originalConfig);
  assert.deepEqual(fs.readFileSync(path.join(paths.backupPath, 'scratch', 'notes', 'source.bin')), Buffer.from([0,1,255]));
  assert.ok(fs.statSync(path.join(paths.backupPath, 'scratch', 'empty')).isDirectory());
  if (process.platform === 'win32') {
    const acl = execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [snapshot], {encoding:'utf8',windowsHide:true});
    assert.doesNotMatch(acl, /Everyone|Authenticated Users|BUILTIN\\Users/i);
  } else {
    assert.equal(fs.statSync(snapshot).mode & 0o077, 0);
    assert.equal(fs.statSync(paths.backupPath).mode & 0o077, 0);
  }
});

test('missing backup, same-size companion corruption and write failure preserve the original', async t => {
  for (const fault of ['missing', 'same-size', 'disk-full']) {
    const p = profile(t);
    const original = fs.readFileSync(p.databasePath);
    let freeSpace;
    const error = await rejected(p, { migrationCheckpoint(phase, paths) {
      if (phase !== 'backup-verified') return;
      const backup = path.join(paths.backupPath, 'scratch', 'minutes.md');
      if (fault === 'missing') fs.renameSync(paths.backupPath, paths.backupPath + '-disconnected');
      else if (fault === 'same-size') {
        const changed = fs.readFileSync(backup);
        changed[0] ^= 1;
        fs.writeFileSync(backup, changed);
      } else {
        // Inject a real filesystem-call failure when fsync commits the staged image.
        const flush = fs.fsyncSync;
        freeSpace = t.mock.method(fs, 'fsyncSync', () => {
          freeSpace.mock.restore();
          throw Object.assign(Error('No space left on device'), {code:'ENOSPC'});
        });
        assert.notEqual(fs.fsyncSync, flush);
      }
    } });
    assert.equal(error.kind, 'migration');
    assert.deepEqual(fs.readFileSync(p.databasePath), original);
    verifyLegacyProfile(p.directory);
    const repaired = await new AppDb(p.databasePath).open();
    assert.equal(repaired.get("SELECT value FROM meta WHERE key='schema_version'").value, '2');
    await repaired.close();
  }
});

test('a failed first active checksum restores the physical v1 snapshot and preserves the candidate', async t => {
  const p = profile(t);
  const original = fs.readFileSync(p.databasePath);
  let directory;
  const error = await rejected(p, { migrationCheckpoint(phase, paths) {
    if (phase !== 'first-reopen') return;
    directory = path.dirname(paths.backupPath);
    const bytes = fs.readFileSync(paths.databasePath);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(paths.databasePath, bytes);
  } });
  assert.equal(error.kind, 'migration');
  assert.deepEqual(fs.readFileSync(p.databasePath), original);
  assert.equal(fs.readdirSync(directory).filter(name => name.startsWith('failed-candidate-')).length, 1);
  await (await new AppDb(p.databasePath).open()).close();
});

test('recovery exports remaining files when the active database is missing', async t => {
  for (const corruptSnapshot of [false,true]) {
    const p = profile(t), out = profile(t);
    await (await new AppDb(p.databasePath).open()).close();
    const store = p.databasePath + '.migration-v2';
    const marker = JSON.parse(fs.readFileSync(path.join(store,'state.json')));
    assert.equal(marker.phase,'complete');
    const snapshot = path.join(store,marker.id,'profile');
    if (corruptSnapshot) fs.writeFileSync(path.join(snapshot,'scratch','minutes.md'),'Changed snapshot');
    const minutes = path.join(p.directory,'scratch','minutes.md');
    fs.writeFileSync(minutes,'Current scratch contents');
    fs.unlinkSync(p.databasePath);
    const error = await rejected(p);
    assert.match(error.message,/Missing active profile/);
    const dest = path.join(out.directory,'missing-database-export');
    error.exportTo(dest);
    const names = fs.readdirSync(dest);
    const note = JSON.parse(fs.readFileSync(path.join(dest,names.find(name=>name.startsWith('recovery-inventory-')))));
    assert.equal(note.missingDatabase,'browser-chat.sqlite');
    assert.equal(fs.existsSync(path.join(dest,'browser-chat.sqlite')),false);
    assert.equal(fs.readFileSync(path.join(dest,'scratch','minutes.md'),'utf8'),'Current scratch contents');
    assert.deepEqual(fs.readFileSync(path.join(dest,'mcp.config.json')),fs.readFileSync(path.join(p.directory,'mcp.config.json')));
    assert.equal(fs.existsSync(p.databasePath),false);
    if (corruptSnapshot) {
      assert.equal(note.legacySnapshot.status,'unavailable');
      assert.match(note.legacySnapshot.reason,/checksum/);
      assert.equal(names.some(name=>name.startsWith('legacy-v1-')),false);
    } else {
      assert.equal(note.legacySnapshot.status,'verified');
      assert.equal(note.legacySnapshot.manifestHash,marker.manifestHash);
      const copied = path.join(dest,note.legacySnapshot.directory);
      verifyLegacyProfile(copied);
      assert.deepEqual(fs.readFileSync(path.join(copied,'browser-chat.sqlite')),fs.readFileSync(path.join(snapshot,'browser-chat.sqlite')));
    }
  }
});

test('the companion receipt survives a disk-full error copying the optional legacy snapshot', async t => {
  for (const fullAfterCopy of [false, true]) {
    await t.test(fullAfterCopy ? 'receipt cannot be updated' : 'receipt records the copy error', async t => {
      const p = profile(t), out = profile(t);
      await (await new AppDb(p.databasePath).open()).close();
      fs.unlinkSync(p.databasePath);
      const error = await rejected(p);
      const dest = path.join(out.directory,'recovery-export');
      const openSync = fs.openSync;
      let copyFailed = false;
      const fileOpen = t.mock.method(fs,'openSync',(file,flags,...rest) => {
        const parts = typeof file === 'string' ? path.relative(dest,file).split(path.sep) : [];
        if (flags === 'wx' && parts.length > 1 && parts[0].includes('legacy-v1-')) {
          copyFailed = true;
          throw Object.assign(Error('Synthetic ENOSPC during legacy snapshot copy'),{code:'ENOSPC'});
        }
        if (flags === 'wx' && fullAfterCopy && copyFailed && parts.length === 1 && parts[0].startsWith('.recovery-inventory-')) {
          throw Object.assign(Error('Synthetic ENOSPC updating recovery receipt'),{code:'ENOSPC'});
        }
        return openSync(file,flags,...rest);
      });
      try { error.exportTo(dest); }
      finally { fileOpen.mock.restore(); }

      assert.ok(copyFailed);
      const names = fs.readdirSync(dest);
      const note = JSON.parse(fs.readFileSync(path.join(dest,names.find(name=>name.startsWith('recovery-inventory-')))));
      assert.equal(note.missingDatabase,'browser-chat.sqlite');
      assert.equal(note.legacySnapshot.status,'unavailable');
      assert.match(note.legacySnapshot.reason,fullAfterCopy ? /was not recorded/ : /Synthetic ENOSPC/);
      assert.equal(names.some(name=>name.startsWith('legacy-v1-')),false);
      const incomplete = names.find(name=>name.startsWith('incomplete-legacy-v1-'));
      assert.ok(incomplete);
      if (!fullAfterCopy) assert.equal(note.legacySnapshot.incompleteDirectory,incomplete);
      for (const name of ['mcp.config.json','scratch/minutes.md']) {
        assert.deepEqual(fs.readFileSync(path.join(dest,name)),fs.readFileSync(path.join(p.directory,name)));
      }
      assert.equal(fs.existsSync(p.databasePath),false);
    });
  }
});

test('future and corrupt databases export their bytes without writing to the profile', async t => {
  for (const kind of ['future','corrupt','truncated']) {
    const p = profile(t), out = profile(t);
    if (kind === 'future') {
      const db = new DatabaseSync(p.databasePath);
      try { db.exec("UPDATE meta SET value='99' WHERE key='schema_version'"); } finally { db.close(); }
    } else fs.writeFileSync(p.databasePath, kind === 'corrupt' ? Buffer.from('unreadable profile') : Buffer.alloc(0));
    const original = fs.readFileSync(p.databasePath);
    const resources = fs.readdirSync(p.directory).sort();
    const error = await rejected(p);
    assert.equal(error.kind, kind === 'future' ? 'future' : 'corrupt');
    const dest = path.join(out.directory, 'new-recovery-export');
    error.exportTo(dest);
    assert.throws(() => error.exportTo(dest));
    assert.throws(() => error.exportTo(path.join(p.directory, 'nested')));
    assert.deepEqual(fs.readFileSync(path.join(dest, 'browser-chat.sqlite')), original);
    assert.deepEqual(fs.readFileSync(path.join(dest, 'scratch', 'minutes.md')), fs.readFileSync(path.join(p.directory, 'scratch', 'minutes.md')));
    assert.deepEqual(fs.readFileSync(p.databasePath), original);
    assert.deepEqual(fs.readdirSync(p.directory).sort(), resources);
  }
});

test('linked scratch files and directory junctions do not enter a backup', async t => {
  const p = profile(t), other = profile(t);
  const original = fs.readFileSync(p.databasePath);
  const external = path.join(other.directory, 'mcp.config.json');
  const externalBytes = fs.readFileSync(external);
  const alias = path.join(p.directory, 'scratch', 'linked');
  fs.linkSync(external, alias);
  try { await rejected(p); } finally { fs.unlinkSync(alias); }
  fs.symlinkSync(other.directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try { await rejected(p); } finally { fs.unlinkSync(alias); }
  assert.deepEqual(fs.readFileSync(p.databasePath), original);
  assert.deepEqual(fs.readFileSync(external), externalBytes);
  await (await new AppDb(p.databasePath).open()).close();
});
