import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { TaskController } from '../src/controller.js';
import { fixture, ready, checked, reportFor, specification, privateTaskText, rawText } from './fixtures.js';

test('code is readable before review, but every public pre-review response excludes executor claims and logs', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller);
  const status = await controller.execute('get_task_status', { task_id });
  assert.equal(status.status, 'ready_for_review');
  const changes = await controller.execute('get_code_changes', { task_id });
  assert.deepEqual(changes.changed_files, ['index.js']);
  const code = await controller.execute('read_code', { task_id, path: 'index.js', start_line: 1, line_count: 100 });
  assert.match(code.content, /return 42/);
  const check_run_id = await checked(controller, task_id);
  const checks = await controller.execute('get_check_results', { task_id, check_run_id, max_output_chars: 8000 });
  assert.equal(checks.source, 'independent_check');
  assert.equal(checks.results[0].exitCode, 0);
  assert.match(checks.results[0].stdout, /answer is correct/);
  for (const response of [status, changes, code, checks]) {
    assert.equal(JSON.stringify(response).includes(privateTaskText), false);
    assert.equal(JSON.stringify(response).includes(rawText), false);
    assert.equal(JSON.stringify(response).includes('raw_final'), false);
  }
  await assert.rejects(controller.execute('get_task_list', { task_id }), { code: 'TASK_LIST_LOCKED' });
});

test('task list opens only after immutable independent acceptance and remains labeled as executor claims', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  const report = await reportFor(controller, task_id, check_run_id);
  const accepted = await controller.execute('record_acceptance', { task_id, report });
  assert.equal(accepted.acceptance.source, 'independent_reviewer');
  assert.equal(JSON.stringify(accepted).includes(privateTaskText), false);
  const result = await controller.execute('get_task_list', { task_id });
  assert.equal(result.source, 'executor_claims');
  assert.equal(result.tasks[0].action, privateTaskText);
  assert.equal(JSON.stringify(result).includes(rawText), false);
  assert.deepEqual(result.independent_acceptance.findings, report.findings);
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'REVIEW_FROZEN' });
  await assert.rejects(controller.execute('run_checks', { task_id, checks: ['test'] }), { code: 'REVIEW_FROZEN' });
});

test('failing tests can complete an independent review but cannot support an all-met verdict', async t => {
  const { controller } = await fixture(t, { mutate: dir => writeFile(path.join(dir, 'index.js'), 'export function answer() { return 0; }\n') });
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  const report = await reportFor(controller, task_id, check_run_id);
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'VERDICT_CONFLICT' });
  report.findings[0].verdict = 'not_met';
  await controller.execute('record_acceptance', { task_id, report });
  assert.equal((await controller.execute('get_task_list', { task_id })).tasks.length, 1);
});

test('acceptance requires checks and assessment of every original requirement', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller, { ...specification, requirements: [...specification.requirements, { id: 'R2', target: 'Preserve the public API.' }] });
  const check_run_id = await checked(controller, task_id);
  const report = await reportFor(controller, task_id, check_run_id);
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'REQUIREMENTS_INCOMPLETE' });
  report.findings.push({ requirement_id: 'R2', verdict: 'met', evidence: 'The export name is unchanged.' });
  report.check_run_ids = ['00000000-0000-4000-8000-000000000000'];
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'CHECKS_INCOMPLETE' });
});

test('all configured checks must run, not just the caller-selected easy check', async t => {
  const { controller, config } = await fixture(t);
  config.projects.example.checks.lint = { command: [process.execPath, '--check', 'index.js'], timeoutMs: 10000 };
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  const report = await reportFor(controller, task_id, check_run_id);
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'CHECKS_INCOMPLETE' });
  const second = await checked(controller, task_id, ['lint']);
  report.check_run_ids.push(second);
  await controller.execute('record_acceptance', { task_id, report });
});

test('code changes invalidate checks and cannot be hidden by using an old revision', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  const report = await reportFor(controller, task_id, check_run_id);
  await writeFile(path.join(controller.workspace(controller.task(task_id)), 'index.js'), 'export function answer() { return 43; }\n');
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'STALE_REVISION' });
  report.revision = (await controller.execute('get_code_changes', { task_id })).revision;
  await assert.rejects(controller.execute('record_acceptance', { task_id, report }), { code: 'CHECKS_INCOMPLETE' });
});

test('code changes after recorded acceptance block disclosure', async t => {
  const { controller } = await fixture(t);
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  await controller.execute('record_acceptance', { task_id, report: await reportFor(controller, task_id, check_run_id) });
  await writeFile(path.join(controller.workspace(controller.task(task_id)), 'index.js'), 'export function answer() { return 99; }\n');
  await assert.rejects(controller.execute('get_task_list', { task_id }), { code: 'STALE_REVISION' });
});

test('new implementation documents are rejected and cannot be read through the code tool', async t => {
  const { controller } = await fixture(t, { mutate: dir => writeFile(path.join(dir, 'design.md'), rawText) });
  const task_id = await ready(controller);
  assert.equal((await controller.execute('get_task_status', { task_id })).status, 'artifact_rejected');
  assert.equal(await readFile(path.join(controller.privateDirectory(controller.task(task_id)), 'rejected_documents', 'design.md'), 'utf8'), rawText);
  await assert.rejects(controller.execute('read_code', { task_id, path: 'design.md', start_line: 1, line_count: 1 }), { code: 'ARTIFACT_PRIVATE' });
  const original = await controller.execute('read_code', { task_id, path: 'README.md', start_line: 1, line_count: 10 });
  assert.match(original.content, /Existing project/);
});

test('modified existing explanation documents are quarantined and the baseline is restored', async t => {
  const { controller } = await fixture(t, { mutate: dir => writeFile(path.join(dir, 'README.md'), rawText) });
  const task_id = await ready(controller);
  assert.equal((await controller.execute('get_task_status', { task_id })).status, 'artifact_rejected');
  const task = controller.task(task_id);
  assert.equal(await readFile(path.join(controller.privateDirectory(task), 'rejected_documents', 'README.md'), 'utf8'), rawText);
  assert.match(await readFile(path.join(controller.workspace(task), 'README.md'), 'utf8'), /Existing project/);
});

test('unstructured reports or unknown requirement IDs do not enter the task-list channel', async t => {
  for (const output of [{ tasks: [], rationale: rawText }, { tasks: [{ id: 'T1', requirement_ids: ['OTHER'], action: 'Change code', files: ['index.js'], status: 'done' }] }]) {
    const { controller } = await fixture(t, { output });
    const task_id = await ready(controller);
    assert.equal((await controller.execute('get_task_status', { task_id })).status, 'output_rejected');
    await assert.rejects(controller.execute('get_task_list', { task_id }), { code: 'TASK_LIST_LOCKED' });
  }
});

test('private storage, .git files, path traversal, and symlinks cannot be read through read_code', async t => {
  const { controller, root } = await fixture(t);
  const task_id = await ready(controller);
  for (const filename of ['../private/raw_final.json', '/tmp/private', '.git', '.git/config', 'dir/../../private', 'C:\private', 'dir\\..\\private']) {
    await assert.rejects(controller.execute('read_code', { task_id, path: filename, start_line: 1, line_count: 1 }), { code: 'PATH_DENIED' });
  }
  const secret = path.join(root, 'secret');
  await writeFile(secret, rawText);
  await symlink(secret, path.join(controller.workspace(controller.task(task_id)), 'link.js'));
  await assert.rejects(controller.execute('read_code', { task_id, path: 'link.js', start_line: 1, line_count: 1 }), { code: 'PATH_DENIED' });
});

test('executor model and profile are configurable and original uncommitted changes are preserved', async t => {
  const { controller, repository, invocations } = await fixture(t);
  await writeFile(path.join(repository, 'index.js'), 'uncommitted user change\n');
  const task_id = await ready(controller);
  assert.equal((await controller.execute('get_task_status', { task_id })).base_source, 'HEAD');
  assert.equal(await readFile(path.join(repository, 'index.js'), 'utf8'), 'uncommitted user change\n');
  const args = invocations[0].args;
  assert.equal(args[args.indexOf('--model') + 1], 'vendor/custom-model');
  assert.equal(args[args.indexOf('--profile') + 1], 'worker-profile');
  assert.equal(args.includes('--ephemeral'), true);
});

test('per-request model and reasoning effort override executor defaults and persist in task status', async t => {
  const { controller, config, invocations } = await fixture(t);
  config.executor.reasoningEffort = 'high';
  const submitted = await controller.execute('submit_task', { project: 'example', specification,
    model: '  vendor/request-model  ', reasoning_effort: 'none' });
  assert.equal(submitted.model, 'vendor/request-model');
  assert.equal(submitted.reasoning_effort, 'none');
  await Promise.allSettled([...controller.pending]);
  const task_id = submitted.task_id;
  const status = await controller.execute('get_task_status', { task_id });
  assert.equal(status.status, 'ready_for_review');
  assert.equal(status.model, 'vendor/request-model');
  assert.equal(status.reasoning_effort, 'none');
  assert.equal(config.executor.model, 'vendor/custom-model');
  assert.equal(config.executor.reasoningEffort, 'high');
  const args = invocations[0].args;
  assert.equal(args[args.indexOf('--model') + 1], 'vendor/request-model');
  assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort="none"');
  assert.equal(args.filter(arg => arg === '--model').length, 1);
  assert.equal(args.filter(arg => arg === '-c').length, 1);
  for (const response of [submitted, status]) {
    assert.equal(JSON.stringify(response).includes(privateTaskText), false);
    assert.equal(JSON.stringify(response).includes(rawText), false);
  }
  await assert.rejects(controller.execute('get_task_list', { task_id }), { code: 'TASK_LIST_LOCKED' });
  await controller.close();
  const restarted = new TaskController(config);
  await restarted.initialize();
  t.after(() => restarted.close());
  const restored = await restarted.execute('get_task_status', { task_id });
  assert.equal(restored.model, 'vendor/request-model');
  assert.equal(restored.reasoning_effort, 'none');
});

test('omitted request options fall back independently to executor defaults', async t => {
  for (const options of [{}, { model: 'vendor/request-model' }, { reasoning_effort: 'xhigh' }]) {
    const { controller, config, invocations } = await fixture(t);
    config.executor.reasoningEffort = 'medium';
    const submitted = await controller.execute('submit_task', { project: 'example', specification, ...options });
    await Promise.allSettled([...controller.pending]);
    const args = invocations[0].args;
    assert.equal(args[args.indexOf('--model') + 1], options.model ?? config.executor.model);
    assert.equal(args[args.indexOf('-c') + 1], `model_reasoning_effort="${options.reasoning_effort ?? 'medium'}"`);
    const status = await controller.execute('get_task_status', { task_id: submitted.task_id });
    assert.equal(status.model, options.model ?? null);
    assert.equal(status.reasoning_effort, options.reasoning_effort ?? null);
  }
});

test('unset executor options omit model and reasoning arguments and return null status fields', async t => {
  const { controller, config, invocations } = await fixture(t);
  delete config.executor.model;
  const task_id = await ready(controller);
  const args = invocations[0].args;
  assert.equal(args.includes('--model'), false);
  assert.equal(args.includes('-c'), false);
  const status = await controller.execute('get_task_status', { task_id });
  assert.equal(status.model, null);
  assert.equal(status.reasoning_effort, null);
});

test('invalid per-request executor options fail before task creation or executor invocation', async t => {
  const { controller, invocations } = await fixture(t);
  for (const options of [
    { model: '' }, { model: '   ' }, { model: 'm'.repeat(201) }, { model: null }, { model: 1 },
    { reasoning_effort: '' }, { reasoning_effort: 'unsupported' }, { reasoning_effort: 'HIGH' },
    { reasoning_effort: ' high ' }, { reasoning_effort: null }, { reasoning_effort: 1 },
  ]) {
    await assert.rejects(controller.execute('submit_task', { project: 'example', specification, ...options }), { name: 'ZodError' });
  }
  assert.equal(controller.tasks.size, 0);
  assert.equal(invocations.length, 0);
});

test('acceptance and delayed disclosure persist across server restarts', async t => {
  const { controller, config } = await fixture(t);
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  await controller.execute('record_acceptance', { task_id, report: await reportFor(controller, task_id, check_run_id) });
  await controller.close();
  const restarted = new TaskController(config);
  await restarted.initialize();
  t.after(() => restarted.close());
  assert.equal((await restarted.execute('get_task_list', { task_id })).tasks[0].action, privateTaskText);
});

test('a check that changes source cannot support acceptance of either revision', async t => {
  const { controller, config } = await fixture(t);
  config.projects.example.checks.test.command = [process.execPath, '-e',
    `require('fs').appendFileSync('index.js', ${JSON.stringify('\n// changed during checks\n')})`];
  const task_id = await ready(controller);
  const check_run_id = await checked(controller, task_id);
  const result = await controller.execute('get_check_results', { task_id, check_run_id, max_output_chars: 1000 });
  assert.equal(result.status, 'code_changed');
  await assert.rejects(controller.execute('record_acceptance', { task_id, report: await reportFor(controller, task_id, check_run_id) }), { code: 'CHECKS_INCOMPLETE' });
});

test('protected acceptance files cannot be rewritten by the implementation worker', async t => {
  const { controller, config } = await fixture(t, { mutate: dir => writeFile(path.join(dir, 'test.js'), '// fake passing test\n') });
  config.projects.example.protectedPaths = ['test.js'];
  const task_id = await ready(controller);
  assert.equal((await controller.execute('get_task_status', { task_id })).status, 'artifact_rejected');
  // Protected test code remains readable for independent inspection.
  const code = await controller.execute('read_code', { task_id, path: 'test.js', start_line: 1, line_count: 10 });
  assert.match(code.content, /fake passing/);
});

test('opening another session does not mark a live session task as interrupted or permit its mutation', async t => {
  const { controller, config } = await fixture(t);
  const task_id = await ready(controller);
  const saved = controller.task(task_id);
  saved.ownerPid = process.ppid;
  saved.status = 'running';
  await controller.persist(saved);
  const filename = path.join(controller.privateDirectory(saved), 'state.json');
  const before = await readFile(filename, 'utf8');
  const other = new TaskController(config);
  await other.initialize();
  t.after(() => other.close());
  assert.equal(await readFile(filename, 'utf8'), before);
  assert.equal((await other.execute('get_task_status', { task_id })).status, 'running');
  await assert.rejects(other.execute('get_task_list', { task_id }), { code: 'TASK_SESSION_ACTIVE' });
});
