'use strict';

// P0.2, G2, A02/A03. Run after build:electron. All provider replies and
// connector/file contents are synthetic. No network transport is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ToolsRegistry } = require('../dist/agent/registry');
const { buildInternalTools } = require('../dist/agent/internalTools');
const { ConnectionManager } = require('../dist/store/connection');
const { AppDb } = require('../dist/store/db');
const { SkillLibrary } = require('../dist/store/skillLibrary');
const { ScratchPad } = require('../dist/services/scratchPad');

const marker = 'fixture_echo';
const other = 'fixture_counter';
const connector = 'mcp__fixture__tavily_search';
const model = 'fixture-model';
const reserved = 'renderer-default-marker';
const selectedUrl = 'https://sources.example.invalid/selected';
const siblingUrl = 'https://other.example.invalid/sibling';
const schema = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};
const canonical = { name: marker, parameters: schema, description: 'Local echo fixture' };
const markerCall = { name: marker, args: { text: 'hello' } };

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function providerReply(protocol, call) {
  if (protocol === 'anthropic') {
    const block = call
      ? { type: 'tool_use', id: 'fixture_call', name: call.name, input: call.args }
      : { type: 'text', text: 'Fixture answer.' };
    return jsonResponse({ content: [block] });
  }
  const message = { role: 'assistant', content: call ? '' : 'Fixture answer.' };
  if (call) {
    message.tool_calls = [{ id: 'fixture_call', type: 'function', function: {
      name: call.name,
      arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
    } }];
  }
  return jsonResponse({ choices: [{ message }] });
}

function wireNames(body) {
  return (body.tools ?? []).map(tool => tool.name ?? tool.function.name).sort();
}

async function suite(t, protocol) {
  const root = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(root, 'browser-chat-invocation-'));
  const db = new AppDb(path.join(directory, 'fixture.sqlite'));
  t.after(async () => {
    try {
      await db.close();
    } finally {
      assert.equal(fs.realpathSync(directory), directory);
      assert.equal(path.dirname(directory), root);
      fs.rmSync(directory, {recursive:true, force:true, maxRetries:5, retryDelay:100});
    }
  });
  await db.open();

  const baseUrl = protocol === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://openai.example.invalid/v1';
  const postUrl = baseUrl + (protocol === 'anthropic' ? '/messages' : '/chat/completions');
  let scenario;
  const unexpectedRequests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    if (url === selectedUrl || url === siblingUrl) {
      scenario.sourceRequests.push(url);
      if (scenario.redirect && url === selectedUrl) return Response.redirect(siblingUrl);
      return new Response('fixture source text', { headers: { 'content-type': 'text/plain' } });
    }
    const modelList = url === baseUrl + '/models';
    const ollamaTags = protocol === 'openai' && url === 'https://openai.example.invalid/api/tags';
    if (!modelList && !ollamaTags && (url !== postUrl || init?.method !== 'POST')) {
      unexpectedRequests.push(url);
      throw new Error('Unexpected transport destination in fixture');
    }
    if (init?.redirect !== 'error') unexpectedRequests.push('redirect permitted for ' + url);
    if (modelList) return jsonResponse({ data: [{ id: model }] });
    if (ollamaTags) return jsonResponse({}, 404);
    const body = JSON.parse(init.body);
    scenario.bodies.push(body);
    assert.ok(scenario.bodies.length <= 3, 'unbounded requests');
    const step = scenario.replies.shift();
    step?.beforeReply?.();
    if (step?.unsupportedTools) return jsonResponse({ error: 'Tools are not supported by this model.' }, 400);
    return providerReply(protocol, step?.call);
  });

  const registry = new ToolsRegistry();
  const counts = new Map();
  function registerMarker(spec) {
    registry.register({ ...spec, handler: async () => {
      counts.set(spec.name, (counts.get(spec.name) ?? 0) + 1);
      return 'marker recorded';
    } });
  }
  registerMarker(canonical);
  registerMarker({ ...canonical, name: other });
  registerMarker({ name: connector, description: 'Controlled connector', parameters: { type: 'object' } });

  const reads = [];
  const scratch = new ScratchPad(directory);
  const encoder = new TextEncoder();
  scratch.save('selected.txt', 'text/plain', encoder.encode('selected marker').buffer);
  scratch.save('sibling.txt', 'text/plain', encoder.encode('sibling marker').buffer);
  const physicalRead = scratch.read.bind(scratch);
  t.mock.method(scratch, 'read', name => { reads.push(name); return physicalRead(name); });
  for (const tool of buildInternalTools({ scratch, registry })) registry.register(tool);
  let grants = new Set();
  const authority = () => ({
    allows: (name, args) => grants.has(name) && (name !== 'web_extract' || !args || args.url === selectedUrl),
    files: () => ['selected.txt'],
    onFileCreated() { assert.fail('This read-only fixture creates no files'); },
  });
  const manager = new ConnectionManager({ registry, authority });
  const withLibrary = new ConnectionManager({ registry, authority, library: new SkillLibrary(db) });
  for (const client of [manager, withLibrary]) {
    const result = await client.connect({ id: 'fixture', name: 'Fixture provider', url: baseUrl });
    assert.equal(result.status, 'connected');
    assert.equal(result.connection.protocol, protocol);
  }
  assert.deepEqual(unexpectedRequests, [], 'Discovery must stay on the selected endpoint');

  async function turn({ selection = {}, allowed = [marker], replies = [], library = false, redirect = false } = {}) {
    grants = new Set(allowed);
    counts.clear();
    reads.length = 0;
    unexpectedRequests.length = 0;
    scenario = { replies: [...replies], bodies: [], events: [], sourceRequests: [], redirect };
    const request = { connectionId: 'fixture', modelId: model, messages: [{ role: 'user', content: 'Hi.' }], ...selection };
    scenario.answer = await (library ? withLibrary : manager).streamChat(request, event => scenario.events.push(event));
    assert.equal(scenario.answer.content, 'Fixture answer.');
    assert.deepEqual(unexpectedRequests, []);
    assert.equal(scenario.replies.length, 0, 'Expected provider response was never requested');
    return scenario;
  }

  await t.test('omitted selection uses live host defaults and installed schema', async () => {
    const { bodies } = await turn({ allowed: [marker, other], replies: [{ call: markerCall }] });
    assert.deepEqual(wireNames(bodies[0]), [marker, other].sort());
    assert.deepEqual([...counts], [[marker, 1]]);
  });

  await t.test('explicit empty names or schemas dominate even when legacy inputs disagree', async () => {
    for (const selection of [
      { toolNames: [] }, { tools: [] },
      { tools: [], toolNames: [marker] }, { tools: [canonical], toolNames: [] },
    ]) {
      const { bodies } = await turn({ selection, library: true });
      assert.deepEqual(wireNames(bodies[0]), []);
      assert.equal(counts.size, 0);
    }
  });

  await t.test('intersect both nonempty selectors and resolve schemas from the catalog', async () => {
    const supplied = { ...canonical, description: reserved, parameters: { type: 'number' } };
    const { bodies } = await turn({
      selection: { tools: [supplied, { ...supplied, name: other }], toolNames: [marker] },
      allowed: [marker, other], library: true, replies: [{ call: markerCall }],
    });
    assert.deepEqual(wireNames(bodies[0]), [marker]);
    const tool = bodies[0].tools[0].function ?? bodies[0].tools[0];
    assert.equal(tool.description, canonical.description);
    assert.deepEqual(tool.parameters ?? tool.input_schema, schema);
    assert.equal(counts.get(marker), 1);
  });

  await t.test('unselected, unknown, disabled, and malformed operations never start', async () => {
    const cases = [
      { call: { name: other, args: { text: 'hello' } }, allowed: [marker, other] },
      { call: { name: 'fixture_missing', args: {} }, allowed: [marker] },
      { call: markerCall, allowed: [] },
      { call: { name: marker, args: '[not-json' }, allowed: [marker] },
      { call: { name: marker, args: [] }, allowed: [marker] },
      { call: { name: marker, args: {} }, allowed: [marker] },
      { call: { name: marker, args: { text: 42 } }, allowed: [marker] },
    ];
    for (const { call, allowed } of cases) {
      const { events } = await turn({ allowed, selection: { toolNames: [marker] }, replies: [{ call }] });
      assert.equal(counts.size, 0, JSON.stringify(call));
      const result = events.find(event => event.type === 'tool_result');
      assert.ok(result, 'A rejected provider call must have a paired tool result');
      assert.doesNotMatch(result.result, /mcp__fixture__/);
    }
  });

  await t.test('a revoked operation cannot start from an earlier advertisement', async () => {
    const { bodies, events } = await turn({ replies: [{ call: markerCall, beforeReply: () => grants.delete(marker) }] });
    assert.deepEqual(wireNames(bodies[0]), [marker]);
    assert.equal(counts.size, 0);
    assert.ok(events.some(event => event.type === 'tool_result'));
  });

  await t.test('nested search inherits host grants and explicit selections', async () => {
    const call = { name: 'web_search', args: { query: 'marker' } };
    for (const [allowed, toolNames, expected] of [
      [['web_search'], ['web_search', connector], 0],
      [['web_search', connector], ['web_search'], 0],
      [['web_search', connector], ['web_search', connector], 1],
    ]) {
      await turn({ allowed, selection: { toolNames }, replies: [{ call }] });
      assert.equal(counts.get(connector) ?? 0, expected);
    }
  });

  await t.test('scratch grants filter listing, allow the selected read, and prevent sibling byte reads', async () => {
    const allowed = ['scratch_list', 'scratch_read'];
    const list = await turn({ allowed, replies: [{ call: { name: 'scratch_list', args: {} } }] });
    const listed = list.events.find(event => event.type === 'tool_result').result;
    assert.match(listed, /selected\.txt/);
    assert.doesNotMatch(listed, /sibling\.txt/);
    const ok = await turn({ allowed, replies: [{ call: { name: 'scratch_read', args: { name: 'selected.txt' } } }] });
    assert.deepEqual(reads, ['selected.txt']);
    assert.match(ok.events.find(event => event.type === 'tool_result').result, /selected marker/);
    const denied = await turn({ allowed, replies: [{ call: { name: 'scratch_read', args: { name: 'sibling.txt' } } }] });
    assert.deepEqual(reads, []);
    assert.doesNotMatch(JSON.stringify(denied.bodies), /sibling marker/);
  });

  await t.test('generation tuning preserves host-owned request fields and no-tools state', async () => {
    const { bodies } = await turn({ selection: { tools: [], params: {
      temperature: 0.25, model: reserved, stream: false,
      messages: [{ role: 'user', content: reserved }], tools: [{ name: reserved }], tool_choice: reserved, system: reserved,
    } } });
    assert.equal(bodies[0].model, model);
    assert.equal(bodies[0].stream, true);
    assert.equal(bodies[0].temperature, 0.25);
    assert.deepEqual(wireNames(bodies[0]), []);
    assert.doesNotMatch(JSON.stringify(bodies[0]), /renderer-default-marker/);
  });

  await t.test('a selected source URL cannot transfer read authority to its redirect destination', async () => {
    const options = { allowed: ['web_extract'], replies: [{ call: { name: 'web_extract', args: { url: selectedUrl } } }] };
    const ok = await turn(options);
    assert.deepEqual(ok.sourceRequests, [selectedUrl]);
    assert.match(ok.events.find(event => event.type === 'tool_result').result, /fixture source text/);
    const denied = await turn({ ...options, redirect: true });
    assert.deepEqual(denied.sourceRequests, [selectedUrl]);
    assert.doesNotMatch(denied.events.find(event => event.type === 'tool_result').result, /fixture source text/);
  });

  await t.test('provider fallback advertises no tools and cannot execute a returned marker', async () => {
    const { bodies } = await turn({ replies: [{ unsupportedTools: true }, { call: markerCall }] });
    assert.deepEqual(wireNames(bodies[0]), [marker]);
    assert.deepEqual(wireNames(bodies[1]), []);
    assert.equal(counts.size, 0);
  });

  await t.test('an ordinary Chat turn calls its primary model once and starts no optional work', async () => {
    const { bodies, events } = await turn({ library: true, allowed: [marker, other, connector] });
    assert.equal(bodies.length, 1);
    assert.deepEqual(wireNames(bodies[0]), []);
    assert.equal(counts.size, 0);
    assert.deepEqual(events.filter(event => event.type === 'skills').flatMap(event => event.skills), []);
  });
}

for (const protocol of ['openai', 'anthropic']) {
  test('scoped invocation through ' + protocol, t => suite(t, protocol));
}
