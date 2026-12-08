import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, configSchema } from '../src/config.js';
import { fixture } from './fixtures.js';

test('configuration resolves paths against the config file and permits arbitrary executor model IDs', async t => {
  const { root, config } = await fixture(t);
  config.stateDir = 'relative-state';
  config.projects.example.path = 'repo';
  config.executor.reasoningEffort = 'xhigh';
  const filename = path.join(root, 'config.json');
  await writeFile(filename, JSON.stringify(config));
  const loaded = await loadConfig(filename);
  assert.equal(loaded.stateDir, path.join(await realpath(root), 'relative-state'));
  assert.equal(loaded.executor.model, 'vendor/custom-model');
  assert.equal(loaded.executor.reasoningEffort, 'xhigh');
});

test('executor reasoning effort is optional and accepts only supported levels', () => {
  assert.equal(configSchema.parse({}).executor.reasoningEffort, undefined);
  for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(configSchema.parse({ executor: { reasoningEffort } }).executor.reasoningEffort, reasoningEffort);
  }
  for (const reasoningEffort of ['', 'unknown', 'HIGH', ' high ', null, 1]) {
    assert.equal(configSchema.safeParse({ executor: { reasoningEffort } }).success, false);
  }
});

test('configuration loads executor model and reasoning effort from environment variables', async t => {
  const { root } = await fixture(t);
  const values = { AGENT_TASK_MCP_STATE_DIR: path.join(root, 'environment-state'),
    AGENT_TASK_MCP_MODEL: 'vendor/environment-model', AGENT_TASK_MCP_REASONING_EFFORT: 'minimal' };
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, values);
  const config = await loadConfig();
  assert.equal(config.executor.model, values.AGENT_TASK_MCP_MODEL);
  assert.equal(config.executor.reasoningEffort, 'minimal');
  process.env.AGENT_TASK_MCP_REASONING_EFFORT = 'unsupported';
  await assert.rejects(loadConfig(), { name: 'ZodError' });
});

test('private state cannot be placed inside a registered repository', async t => {
  const { root, config } = await fixture(t);
  config.stateDir = path.join(config.projects.example.path, '.state');
  const filename = path.join(root, 'config.json');
  await writeFile(filename, JSON.stringify(config));
  await assert.rejects(loadConfig(filename), { code: 'STATE_OVERLAP' });
});

test('unsupported execution adapters fail explicitly', () => {
  assert.equal(configSchema.safeParse({ executor: { backend: 'unknown-adapter' }, projects: {} }).success, false);
});
