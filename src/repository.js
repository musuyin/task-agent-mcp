import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { isWithin } from './config.js';
import { TaskError, requireCondition } from './errors.js';

const exec = promisify(execFile);
export async function git(directory, args) {
  const result = await exec('git', ['-C', directory, ...args], { maxBuffer: 20000000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return result.stdout;
}

export async function createWorktree(repository, directory) {
  const top = (await git(repository, ['rev-parse', '--show-toplevel'])).trim();
  requireCondition(await realpath(top) === await realpath(repository), 'REPOSITORY_ROOT', 'Register the repository root.');
  // Start at HEAD. Preserve all uncommitted changes in the original repository.
  const base = (await git(repository, ['rev-parse', 'HEAD'])).trim();
  await git(repository, ['worktree', 'add', '--detach', directory, base]);
  return base;
}

export function validateRelativePath(filename) {
  requireCondition(typeof filename === 'string' && filename.length > 0 && !filename.includes('\0')
    && !filename.includes('\\') && !path.isAbsolute(filename)
    && !filename.split('/').some(part => part === '..' || part === '.git')
    && !/^[A-Za-z]:/.test(filename), 'PATH_DENIED', 'Use a relative path inside the task worktree.');
}

export async function readWorkspaceFile(directory, filename) {
  validateRelativePath(filename);
  const target = path.resolve(directory, filename);
  requireCondition(isWithin(directory, target), 'PATH_DENIED', 'The file is outside the task worktree.');
  let current = directory;
  for (const part of path.relative(directory, target).split(path.sep)) {
    current = path.join(current, part);
    requireCondition(!(await lstat(current)).isSymbolicLink(), 'PATH_DENIED', 'Symlink reads are not supported.');
  }
  const stat = await lstat(target);
  requireCondition(stat.isFile() && stat.size <= 2000000, 'FILE_LIMIT', 'Read a text file smaller than 2 MB.');
  const buffer = await readFile(target);
  requireCondition(!buffer.includes(0), 'BINARY_FILE', 'This tool reads text files.');
  return buffer;
}

export async function snapshot(directory, base) {
  const names = new Set((await git(directory, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))
    .split('\0').filter(Boolean));
  const hash = createHash('sha256');
  for (const name of [...names].sort()) {
    validateRelativePath(name);
    const target = path.join(directory, name);
    hash.update(JSON.stringify(name));
    try {
      const stat = await lstat(target);
      if (stat.isDirectory()) throw new TaskError('SUBMODULE_UNSUPPORTED', 'Submodule worktrees are not supported.');
      hash.update(JSON.stringify({ mode: stat.mode & 0o777, size: stat.size }));
      if (stat.isSymbolicLink()) hash.update(await readlink(target));
      else {
        // Hash binary assets without exposing or following them through read_code.
        let current = directory;
        for (const part of name.split('/').slice(0, -1)) {
          current = path.join(current, part);
          requireCondition(!(await lstat(current)).isSymbolicLink(), 'PATH_DENIED', 'Symlink directories are not supported.');
        }
        for await (const chunk of createReadStream(target)) hash.update(chunk);
      }
    } catch (error) {
      if (error.code === 'ENOENT') hash.update('deleted');
      else throw error;
    }
  }
  const tracked = (await git(directory, ['diff', '--name-only', '-z', base, '--'])).split('\0').filter(Boolean);
  const added = (await git(directory, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  return { revision: hash.digest('hex'), changedFiles: [...new Set([...tracked, ...added])].sort() };
}
