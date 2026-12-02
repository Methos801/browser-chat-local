'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AnthropicAdapter } = require('../dist/protocol/anthropic');
const { AppDb } = require('../dist/store/db');
const { ConnectionManager } = require('../dist/store/connection');

const modelId = 'fixture-model';
const secondId = 'second-fixture-model';

function json(response, value, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function endpoint(t, receive) {
  const server = http.createServer(receive);
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function delta(text) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

test('catalog faults retain the saved models and a response streaming on the same route', { timeout: 15000 }, async t => {
  let catalog = response => json(response, { data: [{ id: modelId }, { id: secondId }] });
  let reply;
  const url = await endpoint(t, (request, response) => {
    switch (request.url) {
      case '/v1/models':
        return catalog(response);
      case '/v1/chat/completions':
        request.resume();
        reply = response;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        return response.write(delta('First '));
      default:
        return json(response, {}, 404);
    }
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-chat-catalog-'));
  const file = path.join(dir, 'profile.sqlite');
  let db = await new AppDb(file).open();
  t.after(async () => {
    await db.close();
    await fs.rm(dir, { recursive: true });
  });
  let manager = new ConnectionManager({ db });
  const connected = await manager.connect({ id: 'fixture', name: 'Fixture', url });
  assert.equal(connected.status, 'connected', connected.message);
  const send = async () => {
    const first = Promise.withResolvers();
    const answer = manager.streamChat({ connectionId: 'fixture', modelId, messages: [{ role: 'user', content: 'Test the streaming reply.' }] }, event => {
      if (event.type === 'token') first.resolve();
    });
    const outcome = answer.then(value => ({ value }), error => ({ error }));
    const stopped = await Promise.race([first.promise, outcome]);
    assert.equal(stopped, undefined, 'Receive the first token while the HTTP reply is open');
    return { outcome };
  };
  const firstAnswer = (await send()).outcome;

  const faults = [
    { respond: response => json(response, { error: 'temporarily unavailable' }, 503), message: /HTTP 503/ },
    { respond: response => response.end('invalid json'), message: /invalid JSON/ },
    { respond: response => json(response, { data: [], error: { message: 'bad gateway' } }), message: /invalid catalog/ },
    { respond: response => json(response, { data: [{ id: secondId }, {}] }), message: /invalid or duplicate model ID/ },
    { respond: response => json(response, { data: [{ id: secondId }, { id: secondId }] }), message: /invalid or duplicate model ID/ },
  ];
  for (const { respond, message } of faults) {
    catalog = respond;
    await assert.rejects(manager.listModels('fixture'), message);
    const [saved] = await manager.listConnections();
    assert.equal(saved.health, 'connected');
    assert.deepEqual(saved.models.map(model => model.id), [modelId, secondId]);
    assert.equal(reply.destroyed, false, 'The open reply survives a failed refresh');
  }
  reply.end(delta('second') + 'data: [DONE]\n\n');
  assert.equal((await firstAnswer).value?.content, 'First second');

  await db.close();
  db = await new AppDb(file).open();
  manager = new ConnectionManager({ db });
  assert.deepEqual((await manager.listConnections())[0].models.map(model => model.id), [modelId, secondId]);

  const secondAnswer = (await send()).outcome;
  const pending = Promise.withResolvers();
  catalog = pending.resolve;
  const stale = manager.listModels('fixture');
  const staleResponse = await pending.promise;
  catalog = response => json(response, { data: [{ id: modelId }] });
  assert.deepEqual((await manager.listModels('fixture')).map(model => model.id), [modelId]);
  json(staleResponse, { data: [] });
  assert.deepEqual((await stale).map(model => model.id), [modelId]);
  assert.equal(reply.destroyed, false, 'A superseded empty catalog cannot terminate the response');

  catalog = response => json(response, { data: [] });
  assert.deepEqual(await manager.listModels('fixture'), []);
  assert.ok((await secondAnswer).error instanceof Error, 'A valid empty catalog retires the removed model');
  assert.equal((await manager.listConnections())[0].health, 'unavailable');
  await db.close();
  db = await new AppDb(file).open();
  assert.deepEqual((await new ConnectionManager({ db }).listConnections())[0].models, []);
});

test('Anthropic discovery assembles all pages and rejects an incomplete refresh', { timeout: 10000 }, async t => {
  let secondPageStatus = 200;
  const url = await endpoint(t, ({ url }, response) => {
    if (url === '/v1/models') return json(response, { data: [{ id: modelId }], last_id: modelId, has_more: true });
    if (url === `/v1/models?after_id=${modelId}`) {
      return json(response, { data: [{ id: secondId }], last_id: secondId, has_more: false }, secondPageStatus);
    }
    return json(response, {}, 404);
  });
  const adapter = new AnthropicAdapter(url, 'synthetic-api-key');
  assert.deepEqual((await adapter.listModels()).map(model => model.id), [modelId, secondId]);
  secondPageStatus = 503;
  await assert.rejects(adapter.listModels(), /HTTP 503/);
});

test('LM Studio retains the last loaded context until native metadata verifies a change', { timeout: 15000 }, async t => {
  const loadedContext = 8192, maximum = 32768;
  const modelPath = '/api/v1/models';
  const modelCatalog = ids => ({ data: ids.map(id => ({ id, context_length: maximum })) });
  let ids = [modelId, secondId];
  let native = response => json(response, { models: ids.map(key => ({ key, max_context_length: maximum,
    loaded_instances: [{ id: key, config: { context_length: loadedContext } }] })) });
  const url = await endpoint(t, ({url}, response) => {
    if (url === '/v1/models') return json(response, modelCatalog(ids));
    if (url === modelPath) return native(response);
    return json(response, {}, 404);
  });
  const settings = { get: () => ({ automatic: false, contextTokens: maximum, maxOutputTokens: 512, memoryRecall: false }) };
  const manager = new ConnectionManager({ settings });
  const input = { id: 'fixture', name: 'LM Studio', url };
  assert.equal((await manager.connect(input)).status, 'connected');
  const assertContext = (loaded, effective) => {
    const info = manager.previewContext({ connectionId: input.id, modelId, messages: [{ role: 'user', content: 'Test limit' }] });
    assert.equal(info.loadedContextTokens, loaded);
    assert.equal(info.limitTokens, effective);
  };
  assertContext(loadedContext, loadedContext);

  // The primary catalog confirms a removal and announces a new model even
  // though the separate local metadata request has temporarily failed.
  ids = [modelId, 'new-model'];
  native = response => json(response, {}, 503);
  let refreshed = await manager.listModels(input.id);
  assert.deepEqual(refreshed.map(model => model.id), ids);
  assert.equal(refreshed[0].loadedContextWindow, loadedContext);
  assert.equal(refreshed[1].loadedContextWindow, undefined);
  assert.throws(() => manager.workRoute(input.id, secondId), /available answer model/);
  assertContext(loadedContext, loadedContext);
  assert.equal((await manager.connect(input)).status, 'connected');
  assertContext(loadedContext, loadedContext);

  native = response => json(response, { models: [{ key: modelId }] });
  await manager.listModels(input.id);
  assertContext(loadedContext, loadedContext);
  native = response => json(response, { models: [{ key: modelId, loaded_instances: [{ id: modelId, config: {} }] }] });
  await manager.listModels(input.id);
  assertContext(loadedContext, loadedContext);
  native = response => json(response, { models: [{ key: modelId, max_context_length: maximum, loaded_instances: [] }] });
  refreshed = await manager.listModels(input.id);
  assert.equal(refreshed[0].loadedContextWindow, undefined);
  assertContext(undefined, maximum);
  ids = [];
  assert.deepEqual(await manager.listModels(input.id), []);
});

test('an Ollama fallback connection refreshes with the tags catalog used to connect', { timeout: 10000 }, async t => {
  let tags = [{ name: modelId }];
  const url = await endpoint(t, ({ url }, response) => {
    if (url === '/api/tags') return json(response, { models: tags });
    return json(response, {}, 404);
  });
  const manager = new ConnectionManager();
  const connected = await manager.connect({ id: 'fixture', name: 'Ollama fixture', url });
  assert.equal(connected.status, 'connected', connected.message);
  assert.equal(connected.connection.protocol, 'ollama');
  tags = [{ name: secondId }];
  assert.deepEqual((await manager.listModels('fixture')).map(model => model.id), [secondId]);
});
