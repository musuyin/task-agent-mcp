import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixture, specification, privateTaskText, rawText } from './fixtures.js';

test('a neutral stdio client runs the full workflow through a real child executor and independent checks', async t => {
  const { root, config, controller } = await fixture(t);
  await controller.close();
  const executable = path.join(root, 'fixture-codex');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cwd = args[args.indexOf('--cd') + 1];
const final = args[args.indexOf('--output-last-message') + 1];
fs.writeFileSync(path.join(cwd, 'index.js'), ${JSON.stringify('export function answer() { return 42; }\n')});
fs.writeFileSync(final, JSON.stringify({tasks:[{id:'T1',requirement_ids:['R1'],action:${JSON.stringify(privateTaskText)},files:['index.js'],status:'done'}]}));
process.stdout.write(${JSON.stringify(rawText)});
process.stderr.write(${JSON.stringify(rawText)});
`);
  await chmod(executable, 0o700);
  config.executor.command = executable;
  const configPath = path.join(root, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url)), '--config', configPath], stderr: 'pipe' });
  let diagnostics = '';
  transport.stderr?.on('data', data => { diagnostics += data.toString(); });
  const client = new Client({ name: 'neutral-stdio-client', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 9);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result.structuredContent;
  };
  const submitted = await call('submit_task', { project: 'example', specification });
  const task_id = submitted.task_id;
  const deadline = Date.now() + 15000;
  let status;
  do {
    status = await call('get_task_status', { task_id });
    if (status.status !== 'running') break;
    assert.ok(Date.now() < deadline, 'executor exceeded the test deadline');
    await delay(30);
  } while (true);
  assert.equal(status.status, 'ready_for_review');
  assert.equal(JSON.stringify(status).includes(privateTaskText), false);
  const changes = await call('get_code_changes', { task_id });
  const code = await call('read_code', { task_id, path: 'index.js' });
  assert.match(code.content, /42/);
  const checked = await call('run_checks', { task_id, checks: ['test'] });
  do {
    status = await call('get_task_status', { task_id });
    if (status.check_runs.find(run => run.check_run_id === checked.check_run_id).status !== 'running') break;
    assert.ok(Date.now() < deadline, 'check exceeded the test deadline');
    await delay(30);
  } while (true);
  const results = await call('get_check_results', { task_id, check_run_id: checked.check_run_id });
  assert.equal(results.results[0].exitCode, 0);
  assert.match(results.results[0].stdout, /answer is correct/);
  assert.equal(JSON.stringify(results).includes(rawText), false);
  const locked = await client.callTool({ name: 'get_task_list', arguments: { task_id } });
  assert.equal(locked.isError, true);
  assert.equal(JSON.parse(locked.content[0].text).code, 'TASK_LIST_LOCKED');
  await call('record_acceptance', { task_id, report: { revision: changes.revision, check_run_ids: [checked.check_run_id],
    findings: [{ requirement_id: 'R1', verdict: 'met', evidence: 'Source and the independent test confirm 42.' }] } });
  const list = await call('get_task_list', { task_id });
  assert.equal(list.tasks[0].action, privateTaskText);
  assert.equal(list.source, 'executor_claims');
  const privateLog = await readFile(path.join(config.stateDir, 'private', task_id, 'raw_stream.jsonl'), 'utf8');
  assert.equal(privateLog, rawText);
  assert.equal(diagnostics.includes(rawText), false);
});

test('stdio starts without a configuration file and follows changing client roots', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))], cwd: a.root,
    env: { AGENT_TASK_MCP_STATE_DIR: path.join(a.root, 'automatic-state') }, stderr: 'pipe' });
  let active = a.repository;
  const client = new Client({ name: 'global-roots-client', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(active).href }] }));
  t.after(() => client.close());
  await client.connect(transport);
  const first = await client.callTool({ name: 'get_current_project', arguments: {} });
  assert.equal(first.structuredContent.project_path, await realpath(a.repository));
  active = b.repository;
  await client.sendRootsListChanged();
  const second = await client.callTool({ name: 'get_current_project', arguments: {} });
  assert.equal(second.structuredContent.project_path, await realpath(b.repository));
  assert.equal(second.structuredContent.context_source, 'mcp_roots');
});

test('stdio starts without roots or configuration and uses the project launch directory', async t => {
  const { root, repository } = await fixture(t);
  const client = new Client({ name: 'cwd-client', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))], cwd: repository,
    env: { AGENT_TASK_MCP_STATE_DIR: path.join(root, 'automatic-state') }, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: 'get_current_project', arguments: {} });
  assert.equal(result.structuredContent.project_path, await realpath(repository));
  assert.equal(result.structuredContent.context_source, 'launch_cwd');
});
