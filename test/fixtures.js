import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configSchema } from '../src/config.js';
import { TaskController } from '../src/controller.js';
import { git } from '../src/repository.js';
import { runCaptured } from '../src/process.js';

export const specification = { goal: 'Return the expected answer.', requirements: [{ id: 'R1', target: 'answer() returns 42.' }], constraints: [] };
export const privateTaskText = 'PRIVATE_TASK_LIST_SENTINEL';
export const rawText = 'PRIVATE_REASONING_SENTINEL';

export async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-task-test-'));
  const repository = path.join(root, 'repo');
  await mkdir(repository);
  await git(repository, ['init', '--object-format=sha1']);
  await writeFile(path.join(repository, 'package.json'), '{"type":"module","scripts":{"test":"node --test test.js"}}');
  await writeFile(path.join(repository, 'index.js'), 'export function answer() { return 41; }\n');
  await writeFile(path.join(repository, 'test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { answer } from './index.js';
test('answer is correct', () => assert.equal(answer(), 42));
`);
  await writeFile(path.join(repository, 'README.md'), 'Existing project documentation.\n');
  await writeFile(path.join(repository, 'asset.bin'), Buffer.from([0, 1, 2, 255]));
  await git(repository, ['add', '.']);
  await git(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture']);
  const config = configSchema.parse({ stateDir: path.join(root, 'state'),
    executor: { command: 'fixture-executor', model: 'vendor/custom-model', profile: 'worker-profile' },
    projects: { example: { path: repository, checks: { test: { command: [process.execPath, '--test', 'test.js'] } } } },
  });
  const invocations = [];
  const runner = async (command, args, runOptions) => {
    if (command !== 'fixture-executor') return runCaptured(command, args, runOptions);
    invocations.push({ command, args, options: runOptions });
    await writeFile(runOptions.stdoutPath, `${rawText}\n`);
    await writeFile(runOptions.stderrPath, `${rawText}\n`);
    await writeFile(path.join(runOptions.cwd, 'index.js'), 'export function answer() { return 42; }\n');
    if (options.mutate) await options.mutate(runOptions.cwd);
    const finalPath = args[args.indexOf('--output-last-message') + 1];
    await writeFile(finalPath, JSON.stringify(options.output ?? { tasks: [{ id: 'T1', requirement_ids: ['R1'],
      action: privateTaskText, files: ['index.js'], status: 'done' }] }));
    return { exitCode: options.exitCode ?? 0, signal: null, reason: null, duration_ms: 1 };
  };
  const controller = new TaskController(config, runner);
  await controller.initialize();
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, repository, config, controller, invocations };
}

export async function ready(controller, spec = specification) {
  const result = await controller.execute('submit_task', { project: 'example', specification: spec });
  await Promise.allSettled([...controller.pending]);
  return result.task_id;
}

export async function checked(controller, task_id, checks = ['test']) {
  const result = await controller.execute('run_checks', { task_id, checks });
  await Promise.allSettled([...controller.pending]);
  return result.check_run_id;
}

export async function reportFor(controller, task_id, check_run_id, verdict = 'met') {
  const changes = await controller.execute('get_code_changes', { task_id });
  return { revision: changes.revision, check_run_ids: [check_run_id],
    findings: [{ requirement_id: 'R1', verdict, evidence: 'Read index.js and ran the configured test against this revision.' }] };
}
