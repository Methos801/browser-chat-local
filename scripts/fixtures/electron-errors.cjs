'use strict';

// Test entry points install this before loading the application. Packaged binaries use
// an external observer and never load fixture modules.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

function reportFailure(failure, directory = path.resolve(__dirname, '../../artifacts/desktop-errors')) {
  const record = {timestamp: new Date().toISOString(), ...failure};
  const file = path.join(directory, 'electron-' + record.pid + '-' + randomUUID() + '.json');
  const staging = file + '.tmp';
  let message;
  try {
    fs.mkdirSync(directory, {recursive:true});
    fs.writeFileSync(staging, JSON.stringify(record, null, 2) + '\n', {flag:'wx', mode:0o600});
    fs.renameSync(staging, file);
    message = 'Electron fixture failure saved to ' + file + '\n';
  } catch (error) {
    try { fs.rmSync(staging, {force:true}); } catch { /* Preserve the original failure. */ }
    message = 'Electron fixture failure without report file: ' + String(error) + '\n' + JSON.stringify(record) + '\n';
  }
  try { fs.writeSync(2, message); } catch { /* The fixture still exits with its original failure. */ }
}

function installElectronErrors(stage, directory) {
  if (process.type !== 'browser') throw Error('Install the fixture handler in an Electron main process.');
  const {app, dialog} = require('electron');
  function fail(kind, cause, context = {}) {
    const error = cause instanceof Error ? cause : Error(String(cause));
    try {
      reportFailure({pid:process.pid, executable:process.execPath, entry:require.main?.filename,
        stage, kind, ...context, message:error.message.slice(0,4000), stack:String(error.stack).slice(0,16000)}, directory);
    } finally {
      // Synchronous recording and a nonzero exit prevent Electron's default native dialog.
      process.exit(1);
    }
  }
  process.prependListener('uncaughtException', error => fail('uncaughtException', error));
  process.prependListener('unhandledRejection', reason => fail('unhandledRejection', reason));
  dialog.showErrorBox = (title, content) => fail('showErrorBox', Error(title + '\n' + content));
  app.on('web-contents-created', (_event, contents) => {
    const identity = {webContentsId:contents.id};
    contents.on('console-message', (details, legacyLevel, legacyMessage, legacyLine, legacySource) => {
      const item = typeof details.message === 'string' ? details :
        {level:legacyLevel, message:legacyMessage, lineNumber:legacyLine, sourceId:legacySource};
      if ((item.level === 'error' || item.level === 3) && /^\s*(?:uncaught\b|unhandled(?: promise)? rejection\b)/i.test(item.message)) {
        // Keep the source location but exclude a data: payload and URL query parameters.
        const location=String(item.sourceId || '').split(/[?#]/)[0];
        fail('renderer-console', Error(String(item.message)), {...identity, source:location.startsWith('data:')?'data:':location,
          line:item.lineNumber});
      }
    });
    contents.on('preload-error', (_event, preload, error) => fail('renderer-preload', error, {...identity, source:preload}));
    contents.on('render-process-gone', (_event, details) => {
      if (details.reason !== 'clean-exit') fail('renderer-process-gone', Error('Renderer process ended: ' + details.reason),
        {...identity, rendererExitCode:details.exitCode});
    });
  });
}

module.exports = {installElectronErrors, reportFailure};
