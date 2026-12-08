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
  const filename = path.join(root, 'config.json');
  await writeFile(filename, JSON.stringify(config));
  const loaded = await loadConfig(filename);
  assert.equal(loaded.stateDir, path.join(await realpath(root), 'relative-state'));
  assert.equal(loaded.executor.model, 'vendor/custom-model');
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
