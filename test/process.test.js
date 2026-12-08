import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCaptured } from '../src/process.js';

async function options(t, overrides = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-process-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { cwd: directory, stdoutPath: path.join(directory, 'stdout'), stderrPath: path.join(directory, 'stderr'),
    maxBytes: 10000, timeoutMs: 10000, ...overrides };
}

test('process capture keeps stdout and stderr separate and passes stdin without a shell', async t => {
  const config = await options(t, { input: 'literal $(not-a-command)' });
  const result = await runCaptured(process.execPath, ['-e', "process.stdin.on('data', d => process.stdout.write(d)); process.stderr.write('separate error');"], config);
  assert.equal(result.exitCode, 0);
  assert.equal(await readFile(config.stdoutPath, 'utf8'), config.input);
  assert.equal(await readFile(config.stderrPath, 'utf8'), 'separate error');
});

test('timeouts terminate the worker rather than reporting completion', async t => {
  const config = await options(t, { timeoutMs: 200 });
  const result = await runCaptured(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], config);
  assert.equal(result.reason, 'timeout');
  assert.notEqual(result.exitCode, 0);
});

test('output bounds stop runaway logs', async t => {
  const config = await options(t, { maxBytes: 1024 });
  const result = await runCaptured(process.execPath, ['-e', "setInterval(() => process.stdout.write('x'.repeat(4096)), 10)"], config);
  assert.equal(result.reason, 'output_limit');
  assert.ok((await readFile(config.stdoutPath)).length <= 1024);
});

test('missing executables produce a sanitized status', async t => {
  const config = await options(t);
  const result = await runCaptured(path.join(config.cwd, 'missing-command'), [], config);
  assert.equal(result.reason, 'spawn_failed');
  assert.equal(Object.hasOwn(result, 'message'), false);
});
