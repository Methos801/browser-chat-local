'use strict';

// Windows native A13 rollback drill. Build the current branch first. In a fresh Git archive of
// 1e62e9280a949bf82fe3a818ddf8f74ec07d31d2, run npm ci, npm run build and electron-builder --win --x64 --dir.
// Install dependencies in that archive itself. Reusing another checkout's node_modules can omit packaged transitive files.
// Run: node scripts/p05-rollback-drill.cjs <old-source-directory> <old-unpacked-executable> [current-unpacked-executable]
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { createLegacyProfile, readLegacyRows, verifyLegacyProfile } = require('./fixtures/legacy-profile.cjs');
const baseline = require('./fixtures/legacy-profile-v1.json');

const sha = data => createHash('sha256').update(data).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const publicBaselineRevision = '1e62e9280a949bf82fe3a818ddf8f74ec07d31d2';
const buildInputsHash = 'c7cb8550f96ee607e70d48a1ed4ab464c0c0ccff9fd8bb1f1bc32c213c32f49b';

function walk(base, relative) {
  return fs.readdirSync(path.join(base, relative), { withFileTypes: true }).flatMap(entry => {
    const child = relative + '/' + entry.name;
    return entry.isDirectory() ? walk(base, child) : [child];
  });
}

function verifyLegacyPackage(sourceDir, executable) {
  const asar = require('@electron/asar');
  const sources = [...walk(sourceDir, 'src/electron').filter(file => file.endsWith('.ts')),
    ...walk(sourceDir, 'src/ui').filter(file => /\.(tsx?|html|css)$/.test(file)),
    'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.ui.json', 'mcp.config.json',
    'scripts/build-ui.mjs', 'scripts/third-party-notices.cjs'].sort();
  const inputs = sources.map(name => [name, sha(fs.readFileSync(path.join(sourceDir, name)))]);
  assert.equal(sha(JSON.stringify(inputs)), buildInputsHash, 'The old build inputs must match the pinned Git archive.');
  const app = path.join(path.dirname(executable), 'resources', 'app.asar');
  const metadata = JSON.parse(asar.extractFile(app, 'package.json').toString());
  assert.equal(metadata.version, baseline.source.appVersion);
  assert.equal(metadata.main, 'dist/main.js');
  // The pinned MCP SDK's startup dependencies must be inside the archived app.
  for (const name of ['express', 'body-parser', 'mime-types']) {
    assert.doesNotThrow(
      () => asar.extractFile(app, path.join('node_modules', name, 'index.js')),
      `The old package is missing ${name}. Run npm ci in the pinned source archive and rebuild its executable.`,
    );
  }
  const files = [...walk(sourceDir, 'dist').filter(file => file.endsWith('.js')),
    'src/ui/bundle.js', 'src/ui/index.html', 'src/ui/styles.css', 'mcp.config.json'];
  assert.equal(files.length, 32);
  for (const name of files) {
    assert.equal(sha(asar.extractFile(app, path.normalize(name))), sha(fs.readFileSync(path.join(sourceDir, name))), 'Packaged ' + name);
  }
  return { revision: publicBaselineRevision, version: metadata.version, sourceFiles: inputs.length,
    packagedFiles: files.length, executableSha256: sha(fs.readFileSync(executable)), asarSha256: sha(fs.readFileSync(app)) };
}

async function websocket(url, startup, timeoutMs, record) {
  const ws = new WebSocket(url);
  const pending = new Map();
  const observers = new Map();
  let sequence = 0;
  function track(entries, key, method, resolve, reject, passive = false) {
    const finish = callback => value => {
      clearTimeout(timer);
      entries.delete(key);
      callback(value);
    };
    const entry = { resolve: finish(resolve), reject: finish(reject) };
    const timer = passive ? undefined : setTimeout(() => {
      const message = `Timed out after ${timeoutMs} ms waiting for debugger ${method}.`;
      record('packaged-debugger-timeout', message);
      entry.reject(Error(message));
    }, timeoutMs);
    entries.set(key, entry);
    return entry;
  }
  const disconnected = () => {
    const error = Error('Packaged renderer disconnected.');
    for (const { reject } of pending.values()) reject(error);
    for (const { reject } of observers.values()) reject(error);
  };
  const close = () => {
    disconnected();
    ws.close();
  };
  ws.addEventListener('close', disconnected, { once: true });
  ws.addEventListener('message', message => {
    const packet = JSON.parse(message.data);
    if (packet.method && observers.has(packet.method)) {
      observers.get(packet.method).resolve(packet.params);
    }
    const call = pending.get(packet.id);
    if (!call) return;
    if (packet.error) call.reject(Error(packet.error.message));
    else call.resolve(packet.result);
  });
  const handshake = new AbortController();
  try {
    await new Promise((resolve, reject) => {
      const options = { once: true, signal: handshake.signal };
      const failed = () => reject(Error('Could not open the packaged renderer debugger.'));
      ws.addEventListener('open', resolve, options);
      ws.addEventListener('error', failed, options);
      ws.addEventListener('close', failed, options);
      startup.addEventListener('abort', () => reject(startup.reason), options);
      if (startup.aborted) reject(startup.reason);
    });
  } catch (error) {
    close();
    throw error;
  } finally {
    handshake.abort();
  }
  return {
    close,
    once(method, { passive = false } = {}) {
      const event = new Promise((resolve, reject) => {
        assert.equal(ws.readyState, WebSocket.OPEN, 'The packaged renderer is disconnected.');
        assert.ok(!observers.has(method), 'Already waiting for ' + method);
        track(observers, method, 'event ' + method, resolve, reject, passive);
      });
      // Callers may arm an event before awaiting a command. Keep cancellation observable
      // even when the command fails first and the caller never reaches the event await.
      void event.catch(() => {});
      return event;
    },
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        assert.equal(ws.readyState, WebSocket.OPEN, 'The packaged renderer is disconnected.');
        const id = ++sequence;
        const entry = track(pending, id, 'command ' + method, resolve, reject);
        try { ws.send(JSON.stringify({ method, params, id })); }
        catch (error) { entry.reject(error); }
      });
    },
  };
}

// Drive a normal packaged executable. The debugger listens only on ephemeral loopback during this run.
// callback receives evaluate(expression), which awaits and returns the real renderer's result.
async function withPackagedRenderer(executable, profile, callback, options={}) {
  assert.ok(path.isAbsolute(executable) && fs.statSync(executable).isFile());
  const dir = fs.realpathSync(profile);
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir()) + path.sep), 'Use an isolated temporary profile.');
  const config = path.join(dir, 'mcp.config.json');
  assert.ok(fs.existsSync(config), 'Use an explicit fixture connector configuration.');
  const protocolTimeoutMs = options.protocolTimeoutMs ?? 60000;
  assert.ok(Number.isSafeInteger(protocolTimeoutMs) && protocolTimeoutMs > 0 && protocolTimeoutMs <= 2147483647);
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const child = spawn(executable, ['--user-data-dir=' + dir, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--disable-backgrounding-occluded-windows', '--disable-gpu'], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, BROWSER_CHAT_MCP_CONFIG: config },
  });
  let diagnostic = '';
  const fatal = Promise.withResolvers();
  const stopping = new AbortController();
  let closing = false, expectedClose = false, recorded = false;
  const record = (kind, message) => {
    if (closing || recorded) return;
    recorded = true;
    require('./fixtures/electron-errors.cjs').reportFailure({pid:child.pid, executable, stage:'Packaged ' + path.basename(dir),
      kind, message, stack:diagnostic.slice(-4000)});
    const failure = Error('Packaged test failed: ' + kind + ' (' + child.pid + '). ' + message);
    fatal.reject(failure);
    stopping.abort(failure);
  };
  child.stderr.on('data', bytes => {
    diagnostic = (diagnostic + bytes.toString()).slice(-12000);
    if (/A JavaScript error occurred in the main process|Uncaught Exception:|UnhandledPromiseRejectionWarning:/.test(diagnostic)) {
      record('packaged-fatal-stderr', diagnostic.slice(-4000));
    }
  });
  const watcher = process.platform === 'win32' ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive','-File',
    path.join(__dirname,'fixtures','observe-packaged-dialog.ps1'), '-TargetProcess', String(child.pid),
    ...(options.fixtureFolder?['-FixtureFolder',options.fixtureFolder]:[])],
    {windowsHide:true, stdio:['ignore','pipe','pipe']}) : undefined;
  let observed='', watcherError='';
  watcher?.stdout.on('data', part => {observed+=part;});
  watcher?.stderr.on('data', part => {watcherError=(watcherError+part).slice(-1500);});
  watcher?.on('error', error => record('fixture-observer-error', error.message));
  watcher?.on('close', code => {
    if (observed) record('packaged-native-dialog', observed.slice(0,4096));
    else if (code && !closing) record('fixture-observer-error', watcherError);
  });
  const exited = new Promise(resolve => {
    child.once('error', error => {
      record('packaged-launch-error', error.message);
      resolve({ code: null, signal: null });
    });
    child.once('exit', (code, signal) => {
      if (!expectedClose || code !== 0) record('packaged-unexpected-exit', 'exit=' + code + ' signal=' + signal);
      resolve({ code, signal });
    });
  });
  let connection, failure;
  try {
    return await Promise.race([fatal.promise, run()]);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    closing = true;
    stopping.abort();
    connection?.close();
    if (watcher) {
      watcher.kill();
      watcher.stdout.destroy();
      watcher.stderr.destroy();
      watcher.unref();
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stderr.destroy();
    const closed = await Promise.race([exited, delay(5000, null, { ref: false })]);
    if (!closed) {
      child.unref();
      throw Error('The packaged application did not exit after termination.', { cause: failure });
    }
  }

  async function run() {
    const startup = AbortSignal.any([stopping.signal, AbortSignal.timeout(45000)]);
    let startupPhase = 'waiting for the local debugger';
    const closeOnStartupAbort = () => connection?.close();
    startup.addEventListener('abort', closeOnStartupAbort, { once: true });
    const evaluate = async expression => {
      stopping.signal.throwIfAborted();
      const reply = await connection.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 25000 });
      if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      return reply.result.value;
    };
    try {
      while (!connection) {
        startup.throwIfAborted();
        const match = diagnostic.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        const port = match?.[1] ?? (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0] : '');
        if (/^\d+$/.test(port)) {
          startupPhase = 'waiting for the Browser Chat debugger target';
          const signal = AbortSignal.any([startup, AbortSignal.timeout(1000)]);
          const targets = await fetch('http://127.0.0.1:' + port + '/json/list', { signal }).then(response => response.json()).catch(() => []);
          startup.throwIfAborted();
          const page = targets.find(target => target.type === 'page' && target.url.includes('app.asar/src/ui/index.html'));
          if (page) connection = await websocket(page.webSocketDebuggerUrl, startup, protocolTimeoutMs, record);
        }
        if (!connection) await delay(75, undefined, { signal: startup });
      }
      startupPhase = 'waiting for the packaged Browser Chat interface';
      while (!(await evaluate('!!window.browserChat && !!document.querySelector(".app")'))) {
        await delay(50, undefined, { signal: startup });
      }
    } catch (error) {
      if (startup.aborted && !stopping.signal.aborted) throw Error('Timed out ' + startupPhase + '. ' + diagnostic, { cause: error });
      throw error;
    } finally {
      startup.removeEventListener('abort', closeOnStartupAbort);
    }
    stopping.signal.throwIfAborted();
    const value = await callback(evaluate, connection);
    stopping.signal.throwIfAborted();
    expectedClose = true;
    await evaluate('setTimeout(() => window.close(), 20); true');
    const close = await Promise.race([exited, delay(10000, null, { ref: false, signal: stopping.signal })]);
    assert.equal(close?.code, 0, 'Packaged application did not close cleanly.');
    return value;
  }
}

module.exports = { withPackagedRenderer };

function schema(profile) {
  const db = new DatabaseSync(path.join(profile, 'browser-chat.sqlite'), { readOnly: true });
  try { return db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value; }
  finally { db.close(); }
}

async function readLegacyWindow(executable, working, rows) {
  return withPackagedRenderer(executable, working, async evaluate => {
    const view = await evaluate(`(async () => {
      const api = window.browserChat;
      const sessions = await api.listConversations(), history = {};
      for (const session of sessions) history[session.id] = await api.loadConversation(session.id);
      const main = sessions.find(session => session.title === 'Atlas reference review');
      const request = {conversationId:main.id,connectionId:main.connectionId,modelId:main.modelId,messages:history[main.id]};
      const preview = await api.contextPreview(request);
      return {sessions,history,summary:preview.summary,bridgeVersion:typeof api.loadBranch,
        settings:await api.getSettings(), facts:await api.listFacts(), skills:await api.listSkills(),
        files:(await api.listFiles()).map(file=>file.name).sort(), routes:await api.listConnections()};
    })()`);
    assert.equal(view.bridgeVersion, 'undefined', 'The original legacy preload must be running.');
    const expected = [...rows.conversations].sort((a,b) => b.updated_at.localeCompare(a.updated_at));
    assert.deepEqual(view.sessions.map(session => session.id), expected.map(row => row.id));
    for (const row of expected) {
      const session = view.sessions.find(item => item.id === row.id);
      assert.deepEqual([session.title, session.connectionId, session.modelId], [row.title, row.connection_id, row.model_id]);
      assert.deepEqual(view.history[row.id], rows.messages.filter(m => m.conversation_id === row.id).map(m => JSON.parse(m.json)));
    }
    const main = expected.find(row => row.title === 'Atlas reference review');
    const recap = JSON.parse(rows.meta.find(row => row.key === 'context:' + main.id).value);
    assert.equal(view.summary, recap.summary, 'The old application accepted its original protected recap.');
    assert.deepEqual(view.routes.map(route => route.id), rows.connections.map(route => route.id));
    assert.deepEqual(view.settings, JSON.parse(rows.skills.find(row => row.name === 'settings').config_json));
    assert.deepEqual(view.facts.map(fact => fact.text), rows.facts.map(row => row.text));
    assert.equal(view.skills.find(skill => skill.id === 'atlas-notes').enabled, true);
    assert.equal(view.skills.find(skill => skill.id === 'web-research').enabled, false);
    assert.deepEqual(view.files, ['minutes.md', 'unassigned.txt']);
    return {sessions:expected.length,messages:Object.values(view.history).flat().length};
  });
}

async function drill(sourceDir, executable) {
  const { AppDb } = require('../dist/store/db');
  const { ConversationStore } = require('../dist/store/conversations');
  const { ChatAccessStore } = require('../dist/store/chatAccess');
  const { ScratchPad } = require('../dist/services/scratchPad');
  const { rollbackAvailability, exportRollback } = require('../dist/store/profileRollback');
  const provenance = verifyLegacyPackage(sourceDir, executable);
  const original = createLegacyProfile();
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, 'browser-chat-two-versions-'));
  const config = path.join(original.directory, 'mcp.config.json');
  const filename = 'followup.txt';
  const fileBytes = Buffer.from('Synthetic post-upgrade artifact.\n');
  let db;
  try {
    verifyLegacyProfile(original.directory);
    const originalRows = readLegacyRows(original.databasePath);
    const source = originalRows.conversations.find(row => row.title === 'Atlas reference review');
    db = await new AppDb(original.databasePath).open();
    const history = new ConversationStore(db);
    const access = new ChatAccessStore(db);
    const post = history.create(source.connection_id, source.model_id);
    const file = new ScratchPad(original.directory).save(filename, 'text/plain', fileBytes);
    access.claimFile(post.id, filename);
    const initial = history.snapshot(post.id);
    const request = history.acceptTurn(post.id, {branchId:initial.branchId,expectedRevision:initial.revision,clientSendId:'rollback-new-work'},
      {role:'user',content:'Save the fixture handoff.'});
    history.appendForRun(post.id, request.branchId, request.runId, {role:'assistant',content:'File saved.',
      toolCalls:[{id:'fixture-write',name:'document_assemble',arguments:{name:filename}}]});
    history.appendForRun(post.id, request.branchId, request.runId, {role:'tool',toolCallId:'fixture-write',content:JSON.stringify(file),toolResult:JSON.stringify(file)});
    history.finishRun(post.id, request.branchId, request.runId, 'completed');
    history.rename(post.id, 'Newer file and handoff');
    const base = history.snapshot(source.id);
    const fork = history.acceptTurn(source.id, {branchId:base.branchId,expectedRevision:base.revision,clientSendId:'rollback-fork',
      forkAt:base.messages.filter(entry => entry.message.role === 'user').at(-1).id}, {role:'user',content:'Review the second option.'});
    history.appendForRun(source.id, fork.branchId, fork.runId, {role:'assistant',content:'New branch after upgrade.'});
    history.finishRun(source.id, fork.branchId, fork.runId, 'completed');
    await db.flush();
    const expected = new Map(history.list().map(session => [session.id, {
      session, snapshots:history.snapshot(session.id).branches.map(branch => history.snapshot(session.id,branch.id)),
    }]));
    const liveHash = sha(fs.readFileSync(original.databasePath));
    assert.equal((await rollbackAvailability(db, original.databasePath, config)).available, true);
    const bundle = await exportRollback(db, original.databasePath, config, path.join(directory, 'rollback'));
    assert.equal(sha(fs.readFileSync(original.databasePath)), liveHash, 'Export must preserve the live database.');
    assert.equal(schema(bundle.legacyProfile), '1');
    assert.equal(schema(bundle.currentProfile), '2');
    assert.equal(sha(fs.readFileSync(path.join(bundle.legacyProfile,'browser-chat.sqlite'))), baseline.databaseSha256);
    verifyLegacyProfile(bundle.legacyProfile);
    assert.equal(sha(fs.readFileSync(path.join(bundle.currentProfile,'browser-chat.sqlite'))), liveHash);
    const manifest = json(path.join(bundle.directory, 'manifest.json'));
    assert.equal(fs.existsSync(path.join(bundle.directory, 'INCOMPLETE.txt')), false);
    assert.deepEqual([manifest.legacy.schema, manifest.current.schema],[1,2]);
    for (const item of manifest.portable) {
      const bytes = fs.readFileSync(path.join(bundle.directory, item.name));
      assert.deepEqual([sha(bytes),bytes.length], [item.sha256,item.size]);
    }
    const portable = json(path.join(bundle.directory, 'conversations.json'));
    assert.equal(portable.format, 1);
    assert.equal(portable.sessions.length, expected.size);
    for (const item of portable.sessions) {
      const {session,snapshots} = expected.get(item.id);
      assert.deepEqual([item.title,item.connectionId,item.modelId,item.createdAt,item.updatedAt],
        [session.title,session.connectionId,session.modelId,session.createdAt,session.updatedAt]);
      assert.equal(item.origin, item.id === post.id ? 'post-upgrade' : 'pre-upgrade');
      assert.equal(item.branches.length, snapshots.length);
      for (const snap of snapshots) {
        const branch = item.branches.find(v => v.id === snap.branchId);
        const ancestry = snap.branches.find(v => v.id === snap.branchId);
        assert.deepEqual([branch.parentId,branch.forkMessageId,branch.revision],
          [ancestry.parentId ?? null,ancestry.forkMessageId ?? null,snap.revision]);
        assert.deepEqual(branch.messages.map(({id,position,message}) => ({id,position,message})),
          snap.messages.map(({id,message},position) => ({id,position,message})));
      }
    }
    const fresh = portable.sessions.find(item => item.id === post.id);
    assert.ok(fresh.branches[0].messages.every(entry => entry.origin === 'post-upgrade'));
    const artifacts = json(path.join(bundle.directory, 'artifacts.json'));
    const artifact = artifacts.artifacts.find(item => item.name === filename);
    assert.deepEqual([artifact.scope,artifact.sessionId,artifact.changeSinceSnapshot], ['session',post.id,'added']);
    assert.equal(artifact.path, 'current-v2/scratch/' + filename);
    assert.deepEqual(fs.readFileSync(path.join(bundle.directory,artifact.path)), fileBytes);
    assert.equal(sha(fileBytes),artifact.sha256);
    assert.ok(artifacts.unresolved.some(item => item.kind === 'unassigned-file' && item.name === 'unassigned.txt'));
    const handoff = fs.readFileSync(bundle.handoffPath,'utf8');
    for (const word of ['legacy-v1/','current-v2/','conversations.json','artifacts.json','3 sessions','4 branches','5 distinct post-upgrade messages']) {
      assert.ok(handoff.includes(word), 'Handoff omits '+word);
    }
    const working = path.join(directory, 'matched-v1-working-copy');
    fs.cpSync(bundle.legacyProfile,working,{recursive:true,errorOnExist:true});
    verifyLegacyProfile(working);
    const legacy = await readLegacyWindow(executable, working, originalRows);
    assert.equal(schema(working), '1');
    verifyLegacyProfile(bundle.legacyProfile);
    const restored = await new AppDb(path.join(bundle.currentProfile, 'browser-chat.sqlite')).open();
    try {
      const restoredHistory = new ConversationStore(restored);
      for (const {session,snapshots} of expected.values()) {
        for (const snap of snapshots) assert.deepEqual(restoredHistory.snapshot(session.id,snap.branchId), snap);
      }
      const scoped = new ChatAccessStore(restored);
      const relocated = new ScratchPad(bundle.currentProfile);
      assert.equal(scoped.owner(filename), post.id);
      assert.deepEqual(relocated.list(scoped.files(post.id)).map(owned => owned.name), [filename]);
      assert.deepEqual(relocated.read(filename),fileBytes);
      assert.equal(relocated.list(scoped.files(source.id)).length, 0);
      assert.notEqual(relocated.list(scoped.files(post.id))[0].path, file.path);
    } finally { await restored.close(); }
    verifyLegacyProfile(bundle.legacyProfile);
    assert.equal(sha(fs.readFileSync(original.databasePath)),liveHash);
    assert.deepEqual(new ScratchPad(original.directory).read(filename),fileBytes);
    console.log(JSON.stringify({provenance,legacy,sessions:expected.size,branches:4,postUpgradeMessages:5,
      restoredFileSha256:artifact.sha256,liveDatabaseUnchanged:true},null,2));
  } finally {
    if (db?.isOpen) await db.close();
    original.cleanup();
    assert.equal(path.dirname(fs.realpathSync(directory)),parent);
    fs.rmSync(directory,{recursive:true});
  }
}

async function verifyRelocatedVault(executable) {
  const { AppDb } = require('../dist/store/db');
  const { exportRollback } = require('../dist/store/profileRollback');
  const original = createLegacyProfile();
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent,'browser-chat-vault-restore-'));
  // This known test value is accepted only by a temporary loopback process.
  const key = 'synthetic-rollback-verification';
  let requests = 0, transmissions = 0;
  const server = http.createServer(async (req,res) => {
    requests++;
    if (req.url.endsWith('/models')) {
      res.end(JSON.stringify({data:[{id:'private-marker'}]}));
    } else if (req.url.endsWith('/chat/completions')) {
      if (req.headers.authorization !== 'Bearer ' + key) {res.writeHead(401).end();return;}
      let body = '';
      for await (const chunk of req) body+=chunk;
      if (!JSON.parse(body).stream) {res.end(JSON.stringify({choices:[{message:{content:'OK'}}]}));return;}
      transmissions++;
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+JSON.stringify({choices:[{delta:{content:'Correct account.'}}]})+'\n\ndata: [DONE]\n\n');
    } else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  let db;
  try {
    const connection = {name:'Synthetic restored account',url:'http://127.0.0.1:'+server.address().port+'/v1',auth:key};
    const account = await withPackagedRenderer(executable,original.directory,async evaluate => {
      return evaluate(`(async () => { const api=window.browserChat;
        const result=await api.connect(${JSON.stringify(connection)}); if(result.status!=='connected')throw Error(result.message);
        const route=result.connection.id, chat=await api.createConversation(route,'private-marker');
        const display=(await api.listConnections()).find(item=>item.id===route);
        return {route,chat:chat.id,persistent:display.credentialsSaved};
      })()`);
    });
    assert.equal(account.persistent,true,'This OS-vault test requires actual persistent encryption.');
    const originalSecretRow = dbPath => {
      const raw = new DatabaseSync(dbPath,{readOnly:true});
      try {return raw.prepare('SELECT value FROM meta WHERE key=?').get('secret:model:'+account.route).value;}
      finally {raw.close();}
    };
    const encrypted = originalSecretRow(original.databasePath);
    assert.ok(encrypted && !Buffer.from(encrypted,'base64').includes(key));
    db = await new AppDb(original.databasePath).open();
    const bundle = await exportRollback(db,original.databasePath,path.join(original.directory,'mcp.config.json'),path.join(directory,'rollback'));
    assert.equal(originalSecretRow(path.join(bundle.currentProfile,'browser-chat.sqlite')),encrypted);
    await db.close();
    const working = path.join(directory,'relocated-v2-working-copy');
    fs.cpSync(bundle.currentProfile,working,{recursive:true,errorOnExist:true});
    const before = requests;
    const saved = await withPackagedRenderer(executable,working,async evaluate => {
      const send = () => evaluate(`(async () => {const api=window.browserChat,id=${JSON.stringify(account.chat)};
        const head=await api.loadBranch(id),events=[];
        await api.streamChat({connectionId:${JSON.stringify(account.route)},modelId:'private-marker',conversationId:id,
          turn:{branchId:head.branchId,expectedRevision:head.revision,clientSendId:crypto.randomUUID()},
          messages:[{role:'user',content:'Synthetic account check.'}]},event=>events.push(event.type));
        return events;
      })()`);
      const route = await evaluate(`window.browserChat.listConnections().then(rows=>rows.find(r=>r.id===${JSON.stringify(account.route)}))`);
      assert.equal(route.authConfigured,true);
      let disposition='retained';
      if (route.health === 'unavailable') {
        disposition='original-key-required';
        assert.equal(route.needsCredential,true);
        assert.ok((await send()).includes('error'));
        assert.equal(requests,before,'A locked restored account must make zero provider requests.');
        assert.equal(transmissions,0);
        const button = text => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}&&!b.disabled)`;
        async function waitFor(expression) {
          const end=Date.now()+8000;
          while(!(await evaluate('!!('+expression+')'))) {
            assert.ok(Date.now()<end,'Restored account action did not reach its expected state.');
            await delay(50);
          }
        }
        const open = `[...document.querySelectorAll('.conn-body')].find(body=>body.querySelector('.conn-name')?.textContent===${JSON.stringify(connection.name)})?.querySelector('button')`;
        await waitFor(open);
        assert.equal(await evaluate('('+open+').textContent.trim()'),'Reconnect account');
        await evaluate('('+open+').click()');
        await waitFor('document.querySelector("#repair-model-key")');
        const enter = async value => {
          await evaluate(`(() => { const box=document.querySelector('#repair-model-key');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(box,${JSON.stringify(value)});
            box.dispatchEvent(new Event('input',{bubbles:true}));
          })()`);
          await waitFor(button('Reconnect'));
          await evaluate('('+button('Reconnect')+').click()');
        };
        await enter('different-fixture-account');
        await waitFor('document.querySelector("[role=dialog] [role=alert]")');
        assert.equal(requests,before,'An alternate credential must be rejected before contacting the restored route.');
        await enter(key);
        await waitFor('!document.querySelector("#repair-model-key")');
        assert.equal(await evaluate(`window.browserChat.listConnections().then(rows=>rows.find(r=>r.id===${JSON.stringify(account.route)})?.needsCredential===true)`),false);
      }
      assert.ok((await send()).includes('done'));
      assert.equal(transmissions,1);
      return disposition;
    });
    assert.equal(originalSecretRow(original.databasePath),encrypted);
    return saved;
  } finally {
    if (db?.isOpen) await db.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    original.cleanup();
    assert.equal(path.dirname(fs.realpathSync(directory)),parent);
    fs.rmSync(directory,{recursive:true});
  }
}

if (require.main === module) {
  const [oldSource, oldExecutable, currentExecutable] = process.argv.slice(2);
  if (!oldSource || !oldExecutable) throw Error('Pass the pinned legacy source directory and its packaged executable.');
  drill(path.resolve(oldSource),path.resolve(oldExecutable)).then(async () => {
    if (currentExecutable) console.log('OS vault after restoring current-v2: '+await verifyRelocatedVault(path.resolve(currentExecutable)));
  }).catch(error => {console.error(error);process.exitCode=1;});
}
