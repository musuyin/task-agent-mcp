import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';

export function terminate(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* The process may already have exited. */ }
}

export async function runCaptured(command, args, options) {
  const stdout = await open(options.stdoutPath, 'w', 0o600);
  const stderr = await open(options.stderrPath, 'w', 0o600);
  const start = Date.now();
  let bytes = 0;
  let reason = null;
  let child;
  let timer;
  const writes = [];
  const capture = (stream, file) => {
    stream.on('data', data => {
      bytes += data.length;
      if (bytes > options.maxBytes) {
        reason ??= 'output_limit';
        terminate(child);
        return;
      }
      stream.pause();
      const write = file.write(data).catch(() => {
        reason ??= 'capture_failed';
        terminate(child);
      }).finally(() => stream.resume());
      writes.push(write);
    });
  };
  try {
    const environment = { ...(options.env ?? process.env) };
    // Independent test processes must not inherit the parent Node test-runner context.
    delete environment.NODE_TEST_CONTEXT;
    child = spawn(command, args, { cwd: options.cwd, env: environment,
      shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    options.onSpawn?.(child);
    capture(child.stdout, stdout);
    capture(child.stderr, stderr);
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
    timer = setTimeout(() => { reason ??= 'timeout'; terminate(child); }, options.timeoutMs);
    const result = await new Promise(resolve => {
      child.once('error', () => { reason ??= 'spawn_failed'; });
      child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
    });
    clearTimeout(timer);
    await Promise.all(writes);
    return { ...result, reason, duration_ms: Date.now() - start };
  } finally {
    clearTimeout(timer);
    await stdout.close();
    await stderr.close();
  }
}
