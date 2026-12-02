'use strict';

// P0.2 · G2 · A03. Temporary profiles and deterministic in-process fetch.
// Run with Node 24 after building the Electron main process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { McpManager } = require('../dist/agent/mcp');
const { ToolsRegistry } = require('../dist/agent/registry');
const { buildInternalTools } = require('../dist/agent/internalTools');
const { AppDb } = require('../dist/store/db');
const { ChatAccessStore } = require('../dist/store/chatAccess');
const { ChatPolicy } = require('../dist/store/chatPolicy');
const { ConnectionManager } = require('../dist/store/connection');
const { ContextStore } = require('../dist/store/context');
const { ConversationStore } = require('../dist/store/conversations');
const { SecretStore } = require('../dist/store/secrets');
const { connectorFetch } = require('../dist/services/connectorFetch');

function json(value, status = 200) {
  return Response.json(value, { status });
}

async function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-chat-route-'));
  const database = path.join(dir, 'profile.sqlite');
  const fixture = { dir, db: await new AppDb(database).open() };
  fixture.reopen = async () => {
    await fixture.db.close();
    fixture.db = await new AppDb(database).open();
  };
  t.after(async () => {
    await fixture.db.close();
    for (const name of ['profile.sqlite', 'connectors.json']) {
      const filename = path.join(dir, name);
      if (fs.existsSync(filename)) fs.unlinkSync(filename);
    }
    fs.rmdirSync(dir);
  });
  return fixture;
}

function catalogPolicy(db, servers, registry, generation, nativeSearchGeneration = () => 'fixture-search-account') {
  return new ChatPolicy(new ChatAccessStore(db), {
    servers, generation, nativeSearchGeneration, schema: name => registry.specs([name])[0],
    conversationExists: id => !!new ConversationStore(db).get(id),
    enabledSkills: () => [],
    scratchPath: () => assert.fail('No scratch access expected'),
  });
}

const echoSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };

test('the real MCP transport uses the selected account and only reviewed arguments', async t => {
  const { db, dir } = await profile(t);
  const history = new ConversationStore(db);
  const chat = history.create('sample-connection', 'sample-model');
  const req = { conversationId: chat.id, messages: [] };
  const operations = [
    { name: 'echo', description: 'Return fixture text', inputSchema: echoSchema },
    { name: 'send_report', description: 'Fixture operation with a downstream recipient',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' } } } },
  ];
  let serverVersion = '1';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init.redirect, 'error', 'The installed MCP HTTP transport must reject redirects');
    assert.equal(url.origin + url.pathname, 'https://connector.example.invalid/mcp');
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const body = JSON.parse(init.body);
    if (body.id == null) return new Response(null, { status: 202 });
    let result;
    if (body.method === 'initialize') {
      result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: serverVersion } };
    } else if (body.method === 'tools/list') {
      result = { tools: operations };
    } else {
      assert.equal(body.method, 'tools/call');
      calls.push({ operation: body.params.name, account: url.searchParams.get('accountToken') });
      result = { content: [{ type: 'text', text: 'marker returned' }] };
    }
    return json({ jsonrpc: '2.0', id: body.id, result });
  });

  let generation = 0;
  const serverName = 'marker';
  const manager = new McpManager(path.join(dir, 'connectors.json'), {
    secrets: new SecretStore(db),
    onAccountChange: name => { assert.equal(name, serverName); generation++; },
  });
  const registry = new ToolsRegistry();
  const policy = catalogPolicy(db, () => manager.list(), registry, () => String(generation));
  const echo = 'mcp__marker__echo';
  const send = 'mcp__marker__send_report';
  const choice = name => policy.view(chat.id).operations.find(op => op.name === name);
  const invoke = (name, args) => registry.scoped(policy.authority(req)).invoke(name, args);
  async function configure(account) {
    manager.save({ name: serverName, transport: 'http',
      url: 'https://connector.example.invalid/mcp?accountToken=' + account });
    await manager.disconnect(serverName);
    registry.removePrefix('mcp__marker__');
    for (const tool of await manager.connectAll(undefined, undefined, serverName)) registry.register(tool);
    assert.ok(choice(echo), 'The fixture connector must actually discover the echo schema');
  }
  try {
    await configure('fixture-one');
    policy.update(chat.id, [choice(echo).key], []);
    assert.equal(await invoke(echo, { text: 'marker' }), 'marker returned');
    assert.deepEqual(calls, [{ operation: 'echo', account: 'fixture-one' }]);
    assert.ok(choice(send).unavailableReason);
    assert.throws(() => policy.update(chat.id, [choice(send).key], []));
    await assert.rejects(invoke(send, { recipient: 'fixture' }));
    await assert.rejects(invoke(echo, { text: 'marker', recipient: 'fixture' }));
    await assert.rejects(invoke(echo, { text: { resource: 'fixture' } }));
    assert.equal(calls.length, 1, 'A rejected operation never reached the connector');
    const priorKey = choice(echo).key;
    await configure('fixture-one');
    assert.equal(choice(echo).key, priorKey);
    assert.equal(choice(echo).allowed, true, 'An equivalent account configuration retains its grant');
    await configure('fixture-two');
    assert.notEqual(choice(echo).key, priorKey);
    assert.equal(choice(echo).allowed, false);
    await assert.rejects(invoke(echo, { text: 'marker' }));
    assert.equal(calls.length, 1);
    policy.update(chat.id, [choice(echo).key], []);
    await invoke(echo, { text: 'marker' });
    assert.deepEqual(calls[1], { operation: 'echo', account: 'fixture-two' });
    assert.equal(fs.readFileSync(path.join(dir, 'connectors.json'), 'utf8').includes('fixture-two'), false);
    const previousImplementation = choice(echo).key;
    serverVersion = '2';
    await configure('fixture-two');
    assert.notEqual(choice(echo).key, previousImplementation, 'A changed implementation with the same schema requires review');
    assert.equal(choice(echo).allowed, false);
    await assert.rejects(invoke(echo, { text: 'marker' }));
    assert.equal(calls.length, 2);
  } finally {
    await manager.close();
  }
});

test('connector responses are bounded before SDK parsing and discovery does not inherit account headers', async t => {
  const endpoint = new URL('https://connector.example.invalid/mcp');
  const discovery = new URL('https://login.example.invalid/metadata');
  const configured = { authorization: 'Bearer fixture-account', 'x-fixture-key': 'synthetic' };
  const fetchBounded = connectorFetch(endpoint, configured, 8);
  let next;
  const hops = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const headers = new Headers(init.headers);
    assert.equal(init.redirect, 'error');
    hops.push(String(input));
    if (String(input) === discovery.href) {
      assert.equal(headers.has('authorization'), false);
      assert.equal(headers.has('x-fixture-key'), false);
      assert.equal(headers.get('accept'), 'application/json');
    } else {
      assert.equal(String(input), endpoint.href);
      assert.equal(headers.get('authorization'), configured.authorization);
    }
    return next();
  });
  const init = { headers: { ...configured, accept: 'application/json' } };
  next = () => new Response('12345678');
  assert.equal(await (await fetchBounded(endpoint, init)).text(), '12345678');
  assert.equal(await (await fetchBounded(discovery, init)).text(), '12345678');
  next = () => new Response('x', { headers: { 'content-length': '9' } });
  await assert.rejects(fetchBounded(endpoint, init), /byte limit/i);
  next = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(5));
      controller.enqueue(new Uint8Array(4));
      controller.close();
    },
  }));
  const streamed = await fetchBounded(endpoint, init);
  await assert.rejects(streamed.arrayBuffer(), /byte limit/i);
  assert.deepEqual(hops, [endpoint.href, discovery.href, endpoint.href, endpoint.href]);
});

test('different local argument vectors retire the prior operation grant', async t => {
  const { db } = await profile(t);
  const id = new ConversationStore(db).create('fixture', 'fixture-model').id;
  const name = 'mcp__local__echo';
  const registry = new ToolsRegistry();
  let starts = 0;
  registry.register({ name, description: 'Fixture echo', parameters: echoSchema,
    handler: async () => { starts++; return 'marker'; } });
  const server = { name: 'local', transport: 'stdio', enabled: true, status: 'connected',
    tools: [{ name: 'echo', description: 'Fixture echo' }], command: 'fixture', args: ['red blue'] };
  const policy = catalogPolicy(db, () => [server], registry, () => 'same-account');
  const choice = () => policy.view(id).operations.find(op => op.name === name);
  const key = choice().key;
  policy.update(id, [key], []);
  const scoped = registry.scoped(policy.authority({ conversationId: id, messages: [] }));
  await scoped.invoke(name, { text: 'fixture' });
  server.args = ['red', 'blue'];
  assert.notEqual(choice().key, key);
  assert.equal(choice().allowed, false);
  await assert.rejects(scoped.invoke(name, { text: 'fixture' }));
  assert.equal(starts, 1);
});

test('web search delegates to an approved connector that accepts only a query', async t => {
  const { db } = await profile(t);
  const id = new ConversationStore(db).create('fixture', 'fixture-model').id;
  const name = 'mcp__search__tavily_search';
  const registry = new ToolsRegistry();
  let received;
  registry.register({ name, description: 'Search fixture',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    handler: async args => { received = args; return 'fixture sources'; } });
  for (const tool of buildInternalTools({ registry })) registry.register(tool);
  const server = { name: 'search', provider: 'tavily', transport: 'http', enabled: true, status: 'connected',
    url: 'https://search.example.invalid/mcp', tools: [{ name: 'tavily_search', description: 'Search fixture' }] };
  const policy = catalogPolicy(db, () => [server], registry, () => 'fixture-account');
  const select = operation => policy.view(id).operations.find(item => item.name === operation).key;
  policy.update(id, [select('web_search'), select(name)], []);
  const scoped = registry.scoped(policy.authority({ conversationId: id, messages: [] }));
  assert.equal(await scoped.invoke('web_search', { query: 'fixture question', max_results: 3 }), 'fixture sources');
  assert.deepEqual(received, { query: 'fixture question' });
});

test('a native search account change withdraws a queued grant for the same URL', async t => {
  const { db } = await profile(t);
  const id = new ConversationStore(db).create('fixture', 'fixture-model').id;
  const url = 'https://api.tavily.com/search';
  let account = 'opaque-account-one';
  const policy = catalogPolicy(db, () => [], new ToolsRegistry(), () => 'fixture', () => account);
  const selection = () => policy.view(id).operations.find(op => op.name === 'web_search');
  const key = selection().key;
  policy.update(id, [key], [url]);
  const queued = policy.authority({ conversationId: id, messages: [] });
  const args = { query: 'fixture', url };
  assert.ok(queued.allows('web_search', args));
  account = 'opaque-account-two';
  assert.equal(queued.allows('web_search', args), false);
  assert.notEqual(selection().key, key);
  assert.equal(selection().allowed, false);
  assert.throws(() => policy.update(id, [key], [url]));
  policy.update(id, [selection().key], [url]);
  assert.ok(policy.authority({ conversationId: id, messages: [] }).allows('web_search', args));
});

const original = 'https://model.example.invalid/v1';
const alternate = 'https://second-model.example.invalid/v1';
const model = 'fixture-model';
const second = 'second-model';
function modelProvider(t) {
  const wire = { available: [model, second], requests: [], submissions: [], onSubmission: undefined };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    wire.requests.push(url.href);
    assert.ok([new URL(original).origin, new URL(alternate).origin].includes(url.origin));
    if (url.pathname === '/api/tags') return json({}, 404);
    if (url.pathname === '/v1/models') return json({ data: wire.available.map(id => ({ id })) });
    assert.equal(url.pathname, '/v1/chat/completions');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    wire.submissions.push({ url: url.href, model: body.model, account: new Headers(init.headers).get('authorization') });
    const after = wire.onSubmission;
    wire.onSubmission = undefined;
    if (after) await after();
    const recap = body.messages[0]?.content?.startsWith('Choose up to eight useful earlier assistant replies');
    return json({ choices: [{ message: { content: recap ? '{"keep":[1]}' : 'The fixture has a sufficiently long answer for a summary.' } }] });
  });
  return wire;
}

test('saved Chat and compaction check the live model and the persisted endpoint identity', async t => {
  const fixture = await profile(t);
  const wire = modelProvider(t);
  const { requests, submissions } = wire;
  let manager;
  let context;
  let history;
  function load() {
    history = new ConversationStore(fixture.db);
    context = new ContextStore(fixture.db);
    manager = new ConnectionManager({ db: fixture.db, context });
  }
  load();
  async function connect(id, name, url) {
    const result = await manager.connect({ id, name, url });
    assert.equal(result.status, 'connected', result.message);
    return result.connection;
  }
  const selected = await connect('selected', 'Original', original);
  await connect('alternative', 'Other endpoint', alternate);
  const chat = history.create(selected.id, model);
  const messages = [
    { role: 'user', content: 'Earlier fixture prompt.' },
    { role: 'assistant', content: 'Earlier fixture answer.' },
    { role: 'user', content: 'Latest fixture request.' },
  ];
  messages.forEach(message => history.append(chat.id, message));
  const request = { conversationId: chat.id, connectionId: selected.id, modelId: model, messages };
  const send = value => manager.streamChat(value, () => {});
  async function assertBothDenied(value) {
    const before = submissions.length;
    await assert.rejects(send(value));
    await assert.rejects(manager.summarize(value));
    assert.equal(submissions.length, before, 'Denied Chat or compaction must not submit any content');
  }
  await send(request);
  const recap = await context.compact(request, messages => manager.summarize({ ...request, messages }));
  assert.equal(recap.mode, 'model');
  await assertBothDenied({ ...request, modelId: second });
  await assertBothDenied({ ...request, connectionId: 'alternative' });
  await assertBothDenied({ ...request, modelId: 'unknown' });
  const beforeRename = submissions.length;
  await connect(selected.id, 'Display rename only', original + '/');
  await send(request);
  assert.ok(submissions.length > beforeRename);
  assert.ok(submissions.every(item => item.url === original + '/chat/completions' && item.model === model));
  assert.deepEqual(history.load(chat.id), messages);

  wire.available = [second];
  await manager.listModels(selected.id);
  await assertBothDenied(request);
  wire.available = [model, second];
  await manager.listModels(selected.id);
  wire.onSubmission = () => manager.removeConnection(selected.id);
  const beforeRevocation = submissions.length;
  await assert.rejects(manager.summarize(request));
  assert.equal(submissions.length, beforeRevocation + 1, 'A response from a withdrawn route cannot trigger another round');
  await assertBothDenied(request);

  await fixture.reopen();
  load();
  const beforeReAdd = requests.length;
  const changed = await manager.connect({ id: selected.id, name: 'Display rename only', url: alternate });
  assert.equal(changed.status, 'error', 'A re-added ID must retain its pre-restart destination');
  assert.equal(requests.length, beforeReAdd, 'Reject remapping before probing the replacement endpoint');
  await assertBothDenied(request);
  assert.deepEqual(history.load(chat.id), messages);
  await connect(selected.id, 'Original endpoint restored', original);
  await send(request);
  assert.ok(submissions.every(item => item.url === original + '/chat/completions' && item.model === model));
});

test('a changed model account requires a separate connection and cannot receive saved history', async t => {
  const fixture = await profile(t);
  const wire = modelProvider(t);
  const accountOne = 'synthetic-model-fixture-one';
  const accountTwo = 'synthetic-model-fixture-two';
  const base = { name: 'Fixture model account', url: original };
  const managerFor = db => new ConnectionManager({ db, secrets: new SecretStore(db) });
  let manager = managerFor(fixture.db);
  const initial = await manager.connect({ ...base, auth: accountOne });
  assert.equal(initial.status, 'connected', initial.message);
  const history = new ConversationStore(fixture.db);
  const chat = history.create(initial.connection.id, model);
  history.append(chat.id, { role: 'user', content: 'Synthetic history.' });
  const request = { conversationId: chat.id, connectionId: initial.connection.id, modelId: model, messages: history.load(chat.id) };
  await manager.streamChat(request, () => {});
  assert.equal(wire.submissions[0].account, 'Bearer ' + accountOne);

  async function rejectCredentialChange() {
    const before = wire.requests.length;
    const changed = await manager.connect({ ...base, id: initial.connection.id, auth: accountTwo });
    assert.equal(changed.status, 'error');
    assert.equal(wire.requests.length, before, 'The changed account must not receive a discovery request on the old ID');
  }
  await rejectCredentialChange();
  const separate = await manager.connect({ ...base, auth: accountTwo });
  assert.equal(separate.status, 'connected', separate.message);
  assert.notEqual(separate.connection.id, initial.connection.id);
  const mismatch = { ...request, connectionId: separate.connection.id };
  await assert.rejects(manager.streamChat(mismatch, () => {}));
  await assert.rejects(manager.summarize(mismatch));
  await manager.removeConnection(initial.connection.id);
  await fixture.reopen();
  manager = managerFor(fixture.db);
  await rejectCredentialChange();
  const anonymous = await manager.connect({ ...base, id: initial.connection.id });
  assert.equal(anonymous.status, 'error');
  await assert.rejects(manager.summarize(request));
  assert.equal(wire.submissions.length, 1, 'The replacement and anonymous accounts receive zero generation requests');
  const restored = await manager.connect({ ...base, id: initial.connection.id, auth: accountOne });
  assert.equal(restored.status, 'connected', restored.message);
  await manager.summarize(request);
  assert.deepEqual(wire.submissions.map(item => item.account), ['Bearer ' + accountOne, 'Bearer ' + accountOne]);
});
