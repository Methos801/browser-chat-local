'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

if (process.type === 'browser') {
  const [mode, directory] = process.argv.slice(-2);
  require('./electron-errors.cjs').installElectronErrors(mode, directory);
  const {app, dialog} = require('electron');
  app.setPath('userData', path.join(directory, 'profile'));
  if (mode === 'uncaughtException') setImmediate(() => {throw Error('synthetic thrown failure');});
  if (mode === 'unhandledRejection') setImmediate(() => {void Promise.reject(Error('synthetic rejected failure'));});
  if (mode === 'showErrorBox') dialog.showErrorBox('Synthetic diagnostic', 'synthetic explicit error box');
  if (mode.startsWith('renderer-')) {
    void app.whenReady().then(async () => {
      const file=path.join(directory,'synthetic-renderer.html');
      const preload=path.join(directory,'synthetic-preload.cjs');
      const script=mode==='renderer-console'?'setTimeout(()=>Promise.reject(Error("synthetic renderer rejection")),0);':'';
      fs.writeFileSync(file,'<!doctype html><title>Synthetic test</title><script>'+script+'</script>');
      if(mode==='renderer-preload')fs.writeFileSync(preload,'throw Error("synthetic preload error");');
      const win=new (require('electron').BrowserWindow)({show:false,webPreferences:
        mode==='renderer-preload'?{preload,contextIsolation:true,sandbox:true}:{contextIsolation:true,sandbox:true}});
      if(win.isVisible())throw Error('The synthetic failure fixture must remain invisible.');
      await win.loadFile(file);
    });
  }
} else {
  const {test} = require('node:test');
  for (const mode of ['uncaughtException', 'unhandledRejection', 'showErrorBox','renderer-console','renderer-preload']) {
    test('owned Electron process captures ' + mode + ' without a visible window', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-chat-failure-capture-'));
      try {
        fs.mkdirSync(path.join(dir, 'profile'));
        const result = spawnSync(require('electron'), ['--noerrdialogs', '--disable-gpu', __filename, mode, dir],
          {windowsHide:true, encoding:'utf8', timeout:12000});
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        const files = fs.readdirSync(dir).filter(file => file.endsWith('.json'));
        assert.equal(files.length, 1);
        const record = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
        assert.equal(record.kind, mode);
        assert.equal(record.stage, mode);
        assert.equal(record.pid, result.pid);
        assert.ok(Number.isFinite(Date.parse(record.timestamp)));
        assert.equal(record.executable, require('electron'));
        if(mode.startsWith('renderer-')){
          assert.ok(record.webContentsId>0);
          assert.match(record.source,/synthetic-(renderer\.html|preload\.cjs)$/);
        }else assert.match(record.stack, /electron-errors-smoke\.cjs/);
        assert.match(record.message, /synthetic/i);
        assert.ok(result.stderr.includes(files[0]));
      } finally { fs.rmSync(dir, {recursive:true, force:true}); }
    });
  }
}
