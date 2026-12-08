import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWithin } from './config.js';
import { TaskError, requireCondition } from './errors.js';
import { git } from './repository.js';
import { TaskController } from './controller.js';

export async function repositoryRoot(directory) {
  try {
    const root = (await git(directory, ['rev-parse', '--show-toplevel'])).trim();
    return await realpath(root);
  } catch { return null; }
}

async function exists(filename) {
  try { return (await stat(filename)).isFile(); } catch { return false; }
}

export async function discoverChecks(repository) {
  const checks = {};
  try {
    const pkg = JSON.parse(await readFile(path.join(repository, 'package.json'), 'utf8'));
    if (typeof pkg.scripts?.test === 'string') {
      checks.test = { command: ['npm', 'test'], timeoutMs: 120000 };
    }
  } catch { /* Other repository types can use their own test command. */ }
  if (!checks.test && await exists(path.join(repository, 'Cargo.toml'))) {
    checks.test = { command: ['cargo', 'test'], timeoutMs: 120000 };
  }
  if (!checks.test && await exists(path.join(repository, 'go.mod'))) {
    checks.test = { command: ['go', 'test', './...'], timeoutMs: 120000 };
  }
  if (!checks.test && (await exists(path.join(repository, 'pytest.ini'))
    || await exists(path.join(repository, 'pyproject.toml')))) {
    let pytest = await exists(path.join(repository, 'pytest.ini'));
    if (!pytest) pytest = /\[tool\.pytest(?:\.|\])/.test(await readFile(path.join(repository, 'pyproject.toml'), 'utf8'));
    if (pytest) checks.test = { command: ['python3', '-m', 'pytest'], timeoutMs: 120000 };
  }
  checks.diff = { command: ['git', 'diff', '--check'], timeoutMs: 10000 };
  return checks;
}

export class ContextController {
  constructor(config, { cwd = process.cwd(), runner, controllerFactory } = {}) {
    this.config = config;
    this.cwd = cwd;
    this.runner = runner;
    this.controllerFactory = controllerFactory ?? (settings => new TaskController(settings, this.runner));
    this.controllers = new Map();
    this.rootProvider = async () => [];
    this.selectedDirectory = null;
    this.closing = false;
  }

  setRootProvider(provider) { this.rootProvider = provider; }

  async resolveDirectory(explicit) {
    const roots = await this.rootProvider();
    const directories = [];
    for (const root of roots) {
      try {
        if (root.uri.startsWith('file:')) directories.push(await realpath(fileURLToPath(root.uri)));
      } catch { /* Ignore nonlocal or unavailable client roots. */ }
    }
    if (explicit) {
      const selected = await repositoryRoot(explicit);
      requireCondition(selected, 'PROJECT_CONTEXT_MISSING', 'The supplied project path is not a Git repository.');
      requireCondition(!directories.length || directories.some(root => isWithin(root, selected) || isWithin(selected, root)),
        'PROJECT_SCOPE', 'Select a repository within the client workspace roots.');
      this.selectedDirectory = selected;
      return { directory: selected, source: 'tool_project_path' };
    }
    const repositories = [...new Set((await Promise.all(directories.map(repositoryRoot))).filter(Boolean))];
    if (repositories.length === 1) return { directory: repositories[0], source: 'mcp_roots' };
    if (repositories.length > 1) {
      if (this.selectedDirectory && repositories.includes(this.selectedDirectory)) {
        return { directory: this.selectedDirectory, source: 'selected_client_root' };
      }
      const cwd = await repositoryRoot(this.cwd);
      if (repositories.includes(cwd)) return { directory: cwd, source: 'mcp_roots_and_cwd' };
      throw new TaskError('PROJECT_CONTEXT_AMBIGUOUS', 'The client has several repositories. Supply project_path to select the active project.');
    }
    if (directories.length) {
      const candidate = await repositoryRoot(this.selectedDirectory ?? this.cwd);
      requireCondition(candidate && directories.some(root => isWithin(root, candidate) || isWithin(candidate, root)),
        'PROJECT_CONTEXT_MISSING', 'The client workspace roots do not identify the active Git repository. Supply project_path.');
      return { directory: candidate, source: 'mcp_roots_and_cwd' };
    }
    const fallback = await repositoryRoot(this.selectedDirectory ?? this.cwd);
    requireCondition(fallback, 'PROJECT_CONTEXT_MISSING', 'The client did not provide a project root and the launch directory is not a Git repository. Supply project_path.');
    return { directory: fallback, source: this.selectedDirectory ? 'selected_project' : 'launch_cwd' };
  }

  async context(args = {}) {
    requireCondition(!this.closing, 'SERVER_STOPPING', 'The MCP session is stopping.');
    const configured = Object.keys(this.config.projects);
    if (configured.length) {
      const key = args.project ?? (configured.length === 1 ? configured[0] : null);
      requireCondition(key && this.config.projects[key], 'PROJECT_NOT_FOUND', 'Select a registered project or use automatic project mode.');
      const controller = await this.controller('configured', this.config);
      return { controller, project: key, source: 'configured_project', settings: this.config.projects[key] };
    }
    const { directory, source } = await this.resolveDirectory(args.project_path);
    requireCondition(!isWithin(directory, this.config.stateDir) && !isWithin(this.config.stateDir, directory),
      'STATE_OVERLAP', 'Keep state storage outside the current repository.');
    const identity = createHash('sha256').update(directory).digest('hex');
    const settings = { path: directory,
      checks: this.config.projectDefaults.checks ?? await discoverChecks(directory),
      forbiddenExtensions: this.config.projectDefaults.forbiddenExtensions,
      protectedPaths: this.config.projectDefaults.protectedPaths };
    const controller = await this.controller(identity, { ...this.config,
      stateDir: path.join(this.config.stateDir, 'projects', identity), projects: { current: settings } });
    return { controller, project: 'current', source, settings: controller.config.projects.current };
  }

  async controller(key, config) {
    requireCondition(!this.closing, 'SERVER_STOPPING', 'The MCP session is stopping.');
    if (!this.controllers.has(key)) {
      const promise = (async () => {
        const controller = this.controllerFactory(config);
        await controller.initialize();
        return controller;
      })();
      this.controllers.set(key, promise);
      promise.catch(() => this.controllers.delete(key));
    }
    return this.controllers.get(key);
  }

  async execute(name, args) {
    if (args.task_id && Object.keys(this.config.projects).length) {
      const controller = await this.controller('configured', this.config);
      requireCondition(!this.closing, 'SERVER_STOPPING', 'The MCP session is stopping.');
      return controller.execute(name, args);
    }
    const context = await this.context(args);
    requireCondition(!this.closing, 'SERVER_STOPPING', 'The MCP session is stopping.');
    if (name === 'get_current_project') return {
      project: context.project, project_path: context.settings.path, context_source: context.source,
      execution_mode: 'detached_worktree', base_source: 'HEAD',
      available_checks: Object.fromEntries(Object.entries(context.settings.checks).map(([key, check]) => [key, check.command])),
      check_limits: 'diff checks whitespace only; test commands are detected from project files or configured globally.',
    };
    return context.controller.execute(name, { ...args, project: context.project });
  }

  async close() {
    this.closing = true;
    const controllers = await Promise.allSettled([...this.controllers.values()]);
    await Promise.allSettled(controllers.filter(result => result.status === 'fulfilled').map(result => result.value.close()));
  }
}
