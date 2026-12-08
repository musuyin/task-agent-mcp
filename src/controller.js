import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { acceptanceSchema, modelSchema, outputSchema, reasoningEffortSchema, specificationSchema, taskListSchema } from './contracts.js';
import { requireCondition } from './errors.js';
import { createWorktree, git, readWorkspaceFile, snapshot, validateRelativePath } from './repository.js';
import { runCaptured, terminate } from './process.js';

function processExists(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

export class TaskController {
  constructor(config, runner = runCaptured) {
    this.config = config;
    this.runner = runner;
    this.tasks = new Map();
    this.children = new Map();
    this.pending = new Set();
    this.persistence = new Map();
    this.closing = false;
  }

  async initialize() {
    this.privateRoot = path.join(this.config.stateDir, 'private');
    this.workspaceRoot = path.join(this.config.stateDir, 'worktrees');
    await mkdir(this.privateRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 });
    for (const id of await readdir(this.privateRoot)) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      const task = JSON.parse(await readFile(path.join(this.privateRoot, id, 'state.json'), 'utf8'));
      const activeElsewhere = task.ownerPid !== process.pid && processExists(task.ownerPid);
      if (!activeElsewhere) {
        if (task.status === 'running') task.status = 'interrupted';
        for (const check of task.checkRuns) {
          if (check.status === 'running') check.status = 'interrupted';
        }
        task.ownerPid = process.pid;
      }
      this.tasks.set(id, task);
      if (!activeElsewhere) await this.persist(task);
    }
  }

  privateDirectory(task) { return path.join(this.privateRoot, task.id); }
  workspace(task) { return path.join(this.workspaceRoot, task.id); }

  async persist(task) {
    const operation = (this.persistence.get(task.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const directory = this.privateDirectory(task);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(task, null, 2), { mode: 0o600 });
      await rename(temporary, path.join(directory, 'state.json'));
    });
    this.persistence.set(task.id, operation);
    await operation;
  }

  task(id) {
    const task = this.tasks.get(id);
    requireCondition(task, 'TASK_NOT_FOUND', 'The task does not exist.');
    return task;
  }

  track(promise) {
    this.pending.add(promise);
    promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
  }

  async submit(args) {
    requireCondition(!this.closing, 'SERVER_STOPPING', 'The server is stopping.');
    requireCondition(![...this.tasks.values()].some(task => task.status === 'running'),
      'EXECUTOR_BUSY', 'Wait for the active implementation task.');
    const project = this.config.projects[args.project];
    requireCondition(project, 'PROJECT_NOT_FOUND', 'Select a registered project.');
    requireCondition(Object.keys(project.checks).length > 0, 'NO_CHECKS', 'Configure at least one independent check.');
    const specification = specificationSchema.parse(args.specification);
    const model = modelSchema.optional().parse(args.model) ?? null;
    const reasoning_effort = reasoningEffortSchema.optional().parse(args.reasoning_effort) ?? null;
    const task = { id: randomUUID(), ownerPid: process.pid, project: args.project, specification, status: 'running',
      model, reasoning_effort,
      createdAt: new Date().toISOString(), checkRuns: [], acceptance: null, disclosedAt: null,
      taskList: null, forbiddenFiles: [] };
    this.tasks.set(task.id, task);
    await this.persist(task);
    this.track(this.implement(task));
    return this.publicStatus(task);
  }

  async implement(task) {
    const project = this.config.projects[task.project];
    const directory = this.privateDirectory(task);
    try {
      task.base = await createWorktree(project.path, this.workspace(task));
      const schemaPath = path.join(directory, 'output_schema.json');
      const finalPath = path.join(directory, 'raw_final.json');
      await writeFile(schemaPath, JSON.stringify(outputSchema(task.specification.requirements.map(item => item.id))), { mode: 0o600 });
      const prompt = [
        'Implement the following specification in the supplied worktree.',
        'Do not create or modify implementation notes, design documents, or explanation documents.',
        'Do not change .gitignore, AGENTS.md, Git metadata, or the independent acceptance criteria.',
        'Existing code may contain comments. Keep comments necessary for the code.',
        'Your final response must contain only the task list required by the output schema.',
        'Use concise action descriptions. Omit rationale, prose reports, and test-result claims.',
        'The reviewer reads the code and runs independent checks before seeing your task list.',
        `Protected document extensions: ${project.forbiddenExtensions.join(', ')}`,
        JSON.stringify(task.specification, null, 2),
      ].join('\n\n');
      await writeFile(path.join(directory, 'specification.json'), JSON.stringify(task.specification, null, 2), { mode: 0o600 });
      requireCondition(!this.closing, 'SERVER_STOPPING', 'The server is stopping.');
      const executor = this.config.executor;
      const args = ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write',
        '--cd', this.workspace(task), '--output-schema', schemaPath, '--output-last-message', finalPath];
      const model = task.model ?? executor.model;
      const reasoningEffort = task.reasoning_effort ?? executor.reasoningEffort;
      if (model) args.push('--model', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (executor.profile) args.push('--profile', executor.profile);
      args.push('-');
      const result = await this.runner(executor.command, args, { cwd: this.workspace(task), input: prompt,
        stdoutPath: path.join(directory, 'raw_stream.jsonl'), stderrPath: path.join(directory, 'stderr.log'),
        timeoutMs: executor.timeoutMs, maxBytes: executor.maxLogBytes,
        onSpawn: child => this.children.set(task.id, child) });
      this.children.delete(task.id);
      task.execution = result;
      if (result.reason || result.exitCode !== 0) { task.status = 'execution_failed'; return; }
      const current = await snapshot(this.workspace(task), task.base);
      task.forbiddenFiles = this.forbiddenFiles(task, current.changedFiles);
      task.executionRevision = current.revision;
      if (task.forbiddenFiles.length) {
        await this.quarantineDocuments(task);
        task.status = 'artifact_rejected';
        return;
      }
      let parsed;
      try {
        const final = await readFile(finalPath);
        requireCondition(final.length <= 2000000, 'FINAL_LIMIT', 'The executor output is too large.');
        parsed = taskListSchema.parse(JSON.parse(final.toString('utf8')));
        const ids = new Set(task.specification.requirements.map(item => item.id));
        requireCondition(new Set(parsed.tasks.map(item => item.id)).size === parsed.tasks.length,
          'TASK_LIST_INVALID', 'Task IDs must be unique.');
        for (const item of parsed.tasks) {
          requireCondition(item.requirement_ids.every(id => ids.has(id)), 'TASK_LIST_INVALID', 'Unknown requirement ID.');
          for (const filename of item.files) validateRelativePath(filename);
        }
      } catch { task.status = 'output_rejected'; return; }
      task.taskList = parsed;
      task.status = 'ready_for_review';
    } catch {
      task.status = this.closing ? 'interrupted' : 'execution_failed';
    } finally {
      this.children.delete(task.id);
      task.finishedAt = new Date().toISOString();
      await this.persist(task);
    }
  }

  forbiddenFiles(task, files) {
    const project = this.config.projects[task.project];
    return files.filter(name => this.isExplanationDocument(task, name)
      || name.split('/').some(part => part === '.gitignore')
      || project.protectedPaths.some(protectedPath => protectedPath.endsWith('/')
        ? name.startsWith(protectedPath) : name === protectedPath));
  }

  isExplanationDocument(task, name) {
    return this.config.projects[task.project].forbiddenExtensions.includes(path.extname(name).toLowerCase())
      || name.split('/').some(part => part === 'AGENTS.md');
  }

  async quarantineDocuments(task) {
    for (const filename of task.forbiddenFiles.filter(name => this.isExplanationDocument(task, name))) {
      validateRelativePath(filename);
      const source = path.join(this.workspace(task), filename);
      const destination = path.join(this.privateDirectory(task), 'rejected_documents', filename);
      try {
        const stat = await lstat(source);
        requireCondition(!stat.isSymbolicLink(), 'PATH_DENIED', 'Symlink documents are not supported.');
        // Validate parent components before moving an artifact out of the worktree.
        let parent = this.workspace(task);
        for (const part of filename.split('/').slice(0, -1)) {
          parent = path.join(parent, part);
          requireCondition(!(await lstat(parent)).isSymbolicLink(), 'PATH_DENIED', 'Symlink directories are not supported.');
        }
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await rename(source, destination);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const original = await git(this.workspace(task), ['ls-tree', '--name-only', '-z', task.base, '--', filename]);
      if (original) await git(this.workspace(task), ['restore', `--source=${task.base}`, '--staged', '--worktree', '--', filename]);
      else await git(this.workspace(task), ['reset', task.base, '--', filename]);
    }
  }

  publicStatus(task) {
    return { task_id: task.id, project: task.project, status: task.status,
      model: task.model ?? null, reasoning_effort: task.reasoning_effort ?? null,
      base_source: 'HEAD', base_commit: task.base ?? null,
      specification: task.specification,
      available_checks: Object.keys(this.config.projects[task.project].checks),
      acceptance_recorded: Boolean(task.acceptance), task_list_disclosed: Boolean(task.disclosedAt),
      artifact_violations: task.forbiddenFiles,
      check_runs: task.checkRuns.map(check => ({ check_run_id: check.id, status: check.status, checks: check.names })),
    };
  }

  async changes(args) {
    const task = this.task(args.task_id);
    requireCondition(task.base && task.status !== 'running', 'TASK_NOT_READY', 'Wait for implementation to stop.');
    const current = await snapshot(this.workspace(task), task.base);
    return { task_id: task.id, revision: current.revision, base_commit: task.base,
      workspace: this.workspace(task), changed_files: current.changedFiles };
  }

  async readCode(args) {
    const task = this.task(args.task_id);
    requireCondition(task.base && task.status !== 'running', 'TASK_NOT_READY', 'Wait for implementation to stop.');
    validateRelativePath(args.path);
    const filename = path.posix.normalize(args.path);
    const compare = value => process.platform === 'linux' ? value : value.toLowerCase();
    const current = await snapshot(this.workspace(task), task.base);
    requireCondition(![...current.changedFiles, ...task.forbiddenFiles].some(name => compare(name) === compare(filename))
      || !this.isExplanationDocument(task, filename),
      'ARTIFACT_PRIVATE', 'Modified explanation documents are not published.');
    const buffer = await readWorkspaceFile(this.workspace(task), filename);
    const lines = buffer.toString('utf8').split('\n');
    return { task_id: task.id, revision: current.revision, path: args.path, total_lines: lines.length,
      start_line: args.start_line, content: lines.slice(args.start_line - 1, args.start_line - 1 + args.line_count).join('\n') };
  }

  async runChecks(args) {
    const task = this.task(args.task_id);
    requireCondition(task.status === 'ready_for_review', 'TASK_NOT_READY', 'Only completed, valid tasks can be checked.');
    requireCondition(!task.acceptance, 'REVIEW_FROZEN', 'The independent review is already recorded. Submit a new task to repeat the workflow.');
    requireCondition(!task.checkRuns.some(check => check.status === 'running'), 'CHECK_BUSY', 'Wait for the active check run.');
    const checks = this.config.projects[task.project].checks;
    const names = [...new Set(args.checks)];
    requireCondition(names.length > 0 && names.every(name => checks[name]), 'CHECK_NOT_ALLOWED', 'Choose configured check IDs.');
    // Reserve before awaiting so concurrent calls cannot start two checks.
    const check = { id: randomUUID(), names, status: 'running', results: [] };
    task.checkRuns.push(check);
    try {
      check.revision = (await snapshot(this.workspace(task), task.base)).revision;
      await this.persist(task);
      this.track(this.check(task, check));
    } catch (error) { check.status = 'interrupted'; await this.persist(task); throw error; }
    return { task_id: task.id, check_run_id: check.id, status: check.status, revision: check.revision };
  }

  async check(task, check) {
    try {
      const directory = path.join(this.privateDirectory(task), 'checks', check.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const name of check.names) {
        requireCondition(!this.closing, 'SERVER_STOPPING', 'The server is stopping.');
        const configured = this.config.projects[task.project].checks[name];
        const result = await this.runner(configured.command[0], configured.command.slice(1), {
          cwd: this.workspace(task), stdoutPath: path.join(directory, `${name}.stdout.log`),
          stderrPath: path.join(directory, `${name}.stderr.log`),
          timeoutMs: configured.timeoutMs, maxBytes: this.config.executor.maxLogBytes,
          onSpawn: child => this.children.set(check.id, child),
        });
        this.children.delete(check.id);
        check.results.push({ check: name, ...result });
      }
      check.finalRevision = (await snapshot(this.workspace(task), task.base)).revision;
      check.status = check.revision !== check.finalRevision ? 'code_changed'
        : check.results.some(result => result.reason) ? 'incomplete' : 'completed';
    } catch { check.status = 'interrupted'; }
    finally {
      this.children.delete(check.id);
      await this.persist(task);
    }
  }

  async checkResults(args) {
    const task = this.task(args.task_id);
    const check = task.checkRuns.find(item => item.id === args.check_run_id);
    requireCondition(check, 'CHECK_NOT_FOUND', 'The check run does not exist for this task.');
    // These logs come from independent execution, never from Codex stdout.
    const results = [];
    for (const item of check.results) {
      const directory = path.join(this.privateDirectory(task), 'checks', check.id);
      const logs = {};
      for (const stream of ['stdout', 'stderr']) {
        const data = await readFile(path.join(directory, `${item.check}.${stream}.log`));
        logs[stream] = data.subarray(0, args.max_output_chars).toString('utf8');
        logs[`${stream}_truncated`] = data.length > args.max_output_chars;
      }
      results.push({ ...item, ...logs });
    }
    return { task_id: task.id, check_run_id: check.id, source: 'independent_check',
      status: check.status, revision: check.revision, final_revision: check.finalRevision, results };
  }

  async recordAcceptance(args) {
    const task = this.task(args.task_id);
    requireCondition(task.status === 'ready_for_review', 'TASK_NOT_READY', 'The task is not ready for acceptance.');
    requireCondition(!task.acceptance, 'REVIEW_FROZEN', 'The independent review is already recorded.');
    requireCondition(!task.checkRuns.some(check => check.status === 'running'), 'CHECK_BUSY', 'Wait for all active checks.');
    const report = acceptanceSchema.parse(args.report);
    const current = await snapshot(this.workspace(task), task.base);
    requireCondition(current.revision === report.revision, 'STALE_REVISION', 'Review the current code revision.');
    requireCondition(this.forbiddenFiles(task, current.changedFiles).length === 0, 'ARTIFACT_REJECTED', 'Protected artifacts changed.');
    const expected = task.specification.requirements.map(item => item.id).sort();
    const actual = report.findings.map(item => item.requirement_id).sort();
    requireCondition(JSON.stringify(expected) === JSON.stringify(actual), 'REQUIREMENTS_INCOMPLETE', 'Assess each original requirement exactly once.');
    requireCondition(new Set(report.check_run_ids).size === report.check_run_ids.length, 'CHECKS_INCOMPLETE', 'Check run IDs must be unique.');
    const runs = report.check_run_ids.map(id => task.checkRuns.find(check => check.id === id));
    requireCondition(runs.every(check => check && check.status !== 'running' && check.revision === report.revision
      && check.finalRevision === report.revision), 'CHECKS_INCOMPLETE', 'Use finished checks for the reviewed code revision.');
    const performed = new Set(runs.flatMap(check => check.results.map(result => result.check)));
    requireCondition(Object.keys(this.config.projects[task.project].checks).every(name => performed.has(name)),
      'CHECKS_INCOMPLETE', 'Run every configured acceptance check.');
    const allMet = report.findings.every(finding => finding.verdict === 'met');
    requireCondition(!allMet || runs.every(check => check.status === 'completed'
      && check.results.every(result => !result.reason && result.exitCode === 0)),
      'VERDICT_CONFLICT', 'Failing or incomplete checks cannot support an all-met verdict.');
    const acceptance = { ...report, recorded_at: new Date().toISOString(), source: 'independent_reviewer' };
    task.acceptance = acceptance;
    try { await this.persist(task); } catch (error) { task.acceptance = null; throw error; }
    return { task_id: task.id, acceptance, task_list_available: true };
  }

  async taskList(args) {
    const task = this.task(args.task_id);
    requireCondition(task.acceptance && task.taskList, 'TASK_LIST_LOCKED', 'Record an independent acceptance report before reading the executor task list.');
    const current = await snapshot(this.workspace(task), task.base);
    requireCondition(current.revision === task.acceptance.revision, 'STALE_REVISION', 'Code changed after acceptance. Start a new task for a fresh independent review.');
    task.disclosedAt ??= new Date().toISOString();
    await this.persist(task);
    return { task_id: task.id, source: 'executor_claims',
      execution_revision: task.executionRevision, reviewed_revision: task.acceptance.revision,
      revision_changed_since_execution: task.executionRevision !== task.acceptance.revision,
      independent_acceptance: task.acceptance, ...task.taskList };
  }

  async execute(name, args) {
    if (args.task_id) {
      let task = this.task(args.task_id);
      if (task.ownerPid !== process.pid) {
        task = JSON.parse(await readFile(path.join(this.privateDirectory(task), 'state.json'), 'utf8'));
        this.tasks.set(task.id, task);
      }
      if (['run_checks', 'record_acceptance', 'get_task_list'].includes(name)) {
        requireCondition(task.ownerPid === process.pid || !processExists(task.ownerPid),
          'TASK_SESSION_ACTIVE', 'Complete this task in its original MCP session while that session is active.');
      }
    }
    const methods = { submit_task: 'submit', get_task_status: 'status', get_code_changes: 'changes',
      read_code: 'readCode', run_checks: 'runChecks', get_check_results: 'checkResults',
      record_acceptance: 'recordAcceptance', get_task_list: 'taskList' };
    if (name === 'get_task_status') return this.publicStatus(this.task(args.task_id));
    return this[methods[name]](args);
  }

  async close() {
    this.closing = true;
    for (const child of this.children.values()) terminate(child);
    await Promise.allSettled([...this.pending]);
  }
}
