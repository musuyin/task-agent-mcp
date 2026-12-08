import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { fixture, ready, specification, privateTaskText, rawText } from './fixtures.js';

async function connect(t, controller) {
  const client = new Client({ name: 'neutral-review-client', version: '1.0.0' });
  const server = createServer(controller);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('MCP exposes client-neutral tools and no private resource or log reader', async t => {
  const client = await connect(t, { execute: async () => ({}) });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(item => item.name).sort(), [
    'get_check_results', 'get_code_changes', 'get_current_project', 'get_task_list', 'get_task_status',
    'read_code', 'record_acceptance', 'run_checks', 'submit_task',
  ]);
  assert.equal(tools.find(item => item.name === 'read_code').annotations.readOnlyHint, true);
  assert.equal(tools.find(item => item.name === 'get_task_list').annotations.readOnlyHint, false);
});

test('MCP enforces the task-list gate and never returns raw executor details', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller);
  const client = await connect(t, controller);
  const denied = await client.callTool({ name: 'get_task_list', arguments: { task_id } });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).code, 'TASK_LIST_LOCKED');
  const result = await client.callTool({ name: 'read_code', arguments: { task_id, path: 'index.js' } });
  assert.match(result.structuredContent.content, /42/);
  for (const item of [denied, result]) {
    assert.equal(JSON.stringify(item).includes(privateTaskText), false);
    assert.equal(JSON.stringify(item).includes(rawText), false);
  }
});

test('MCP rejects invalid inputs before backend invocation', async t => {
  let count = 0;
  const client = await connect(t, { execute: async () => { count++; return {}; } });
  const result = await client.callTool({ name: 'read_code', arguments: { task_id: 'bad-id', path: 'file', line_count: 0 } });
  assert.equal(result.isError, true);
  assert.equal(count, 0);
});

test('MCP validates and forwards per-request executor options', async t => {
  const received = [];
  const client = await connect(t, { execute: async (name, args) => { received.push(args); return {}; } });
  for (const reasoning_effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    const result = await client.callTool({ name: 'submit_task', arguments: { specification,
      model: `  ${'m'.repeat(200)}  `, reasoning_effort } });
    assert.equal(result.isError, undefined);
    assert.equal(received.at(-1).model, 'm'.repeat(200));
    assert.equal(received.at(-1).reasoning_effort, reasoning_effort);
  }
  for (const options of [
    { model: '' }, { model: '   ' }, { model: 'm'.repeat(201) }, { model: null }, { model: 1 },
    { reasoning_effort: 'unsupported' }, { reasoning_effort: ' high ' }, { reasoning_effort: null },
  ]) {
    const result = await client.callTool({ name: 'submit_task', arguments: { specification, ...options } });
    assert.equal(result.isError, true);
  }
  assert.equal(received.length, 6);
});

test('unexpected errors are replaced rather than leaking paths or task text', async t => {
  const client = await connect(t, { execute: async () => { throw new Error(rawText); } });
  const result = await client.callTool({ name: 'get_task_status', arguments: { task_id: '00000000-0000-4000-8000-000000000000' } });
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes(rawText), false);
});
