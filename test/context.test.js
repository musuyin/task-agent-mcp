import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ContextController, discoverChecks } from '../src/context.js';
import { createServer } from '../src/server.js';
import { fixture } from './fixtures.js';

function runtime(t, config, options = {}) {
  const context = new ContextController({ ...config, projects: {} }, options);
  t.after(() => context.close());
  return context;
}

test('automatic mode uses the launch directory and detects checks without project registration', async t => {
  const { config, repository } = await fixture(t);
  const context = runtime(t, config, { cwd: repository });
  const current = await context.execute('get_current_project', {});
  assert.equal(current.project_path, await realpath(repository));
  assert.equal(current.context_source, 'launch_cwd');
  assert.deepEqual(current.available_checks.test, ['npm', 'test']);
  assert.equal(current.execution_mode, 'detached_worktree');
});

test('MCP roots take priority over an unrelated launch directory and follow A-to-B changes', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const context = runtime(t, a.config, { cwd: a.root });
  let roots = [{ uri: pathToFileURL(a.repository).href }];
  context.setRootProvider(async () => roots);
  const first = await context.context();
  assert.equal(first.settings.path, await realpath(a.repository));
  roots = [{ uri: pathToFileURL(b.repository).href }];
  const second = await context.context();
  assert.equal(second.settings.path, await realpath(b.repository));
  assert.notEqual(first.controller.config.stateDir, second.controller.config.stateDir);
  assert.notEqual(first.controller, second.controller);
});

test('a non-Git launch directory does not silently use the server installation repository', async t => {
  const { root, config } = await fixture(t);
  const context = runtime(t, config, { cwd: root });
  await assert.rejects(context.execute('get_current_project', {}), { code: 'PROJECT_CONTEXT_MISSING' });
});

test('several client roots require an explicit active project when cwd cannot select one', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const context = runtime(t, a.config, { cwd: a.root });
  context.setRootProvider(async () => [a.repository, b.repository].map(directory => ({ uri: pathToFileURL(directory).href })));
  await assert.rejects(context.execute('get_current_project', {}), { code: 'PROJECT_CONTEXT_AMBIGUOUS' });
  const selected = await context.execute('get_current_project', { project_path: b.repository });
  assert.equal(selected.project_path, await realpath(b.repository));
  assert.equal((await context.execute('get_current_project', {})).project_path, await realpath(b.repository));
});

test('an explicit project must stay within the client workspace roots', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const context = runtime(t, a.config, { cwd: a.repository });
  context.setRootProvider(async () => [{ uri: pathToFileURL(a.repository).href }]);
  await assert.rejects(context.execute('get_current_project', { project_path: b.repository }), { code: 'PROJECT_SCOPE' });
});

test('a broad workspace root can use the launch directory to identify a nested repository', async t => {
  const { config, root, repository } = await fixture(t);
  const context = runtime(t, config, { cwd: repository });
  context.setRootProvider(async () => [{ uri: pathToFileURL(root).href }]);
  const current = await context.execute('get_current_project', {});
  assert.equal(current.project_path, await realpath(repository));
});

test('check detection supports Cargo, Go, and pytest and labels the structural fallback', async t => {
  const { root } = await fixture(t);
  for (const [filename, content, expected] of [
    ['Cargo.toml', '', ['cargo', 'test']],
    ['go.mod', '', ['go', 'test', './...']],
    ['pyproject.toml', '[tool.pytest.ini_options]', ['python3', '-m', 'pytest']],
  ]) {
    const directory = path.join(root, filename);
    await mkdir(directory);
    await writeFile(path.join(directory, filename), content);
    assert.deepEqual((await discoverChecks(directory)).test.command, expected);
  }
  assert.deepEqual((await discoverChecks(root)).diff.command, ['git', 'diff', '--check']);
});

test('an actual MCP roots/list exchange selects the client project', async t => {
  const { config, root, repository } = await fixture(t);
  const context = runtime(t, config, { cwd: root });
  const server = createServer(context);
  const client = new Client({ name: 'roots-aware-client', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(repository).href, name: 'active-project' }] }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const result = await client.callTool({ name: 'get_current_project', arguments: {} });
  assert.equal(result.structuredContent.project_path, await realpath(repository));
  assert.equal(result.structuredContent.context_source, 'mcp_roots');
});
