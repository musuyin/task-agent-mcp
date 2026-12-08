import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireCondition } from './errors.js';

const checkSchema = z.object({
  command: z.array(z.string().min(1).max(2000)).min(1).max(50),
  timeoutMs: z.number().int().min(100).max(3600000).default(120000),
}).strict();
export const configSchema = z.object({
  stateDir: z.string().min(1).default('.state'),
  executor: z.object({
    backend: z.literal('codex').default('codex'),
    command: z.string().min(1).default('codex'),
    model: z.string().min(1).optional(),
    profile: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(100).max(7200000).default(1800000),
    maxLogBytes: z.number().int().min(1024).max(100000000).default(20000000),
  }).strict().default({}),
  projects: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), z.object({
    path: z.string().min(1),
    checks: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), checkSchema),
    forbiddenExtensions: z.array(z.string().regex(/^\.[a-z0-9]+$/)).default(['.md', '.mdx', '.rst', '.adoc']),
    protectedPaths: z.array(z.string().min(1).max(500)).default([]),
  }).strict()),
}).strict();

export function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function canonicalPath(filename) {
  try { return await realpath(filename); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(await canonicalPath(path.dirname(filename)), path.basename(filename));
  }
}

export async function loadConfig(filename) {
  const config = configSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  const directory = path.dirname(path.resolve(filename));
  config.stateDir = await canonicalPath(path.resolve(directory, config.stateDir));
  for (const project of Object.values(config.projects)) {
    project.path = await realpath(path.resolve(directory, project.path));
    requireCondition(!isWithin(project.path, config.stateDir) && !isWithin(config.stateDir, project.path),
      'STATE_OVERLAP', 'Keep state storage outside registered repositories.');
  }
  return config;
}
