import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { reasoningEffortSchema } from './contracts.js';
import { requireCondition } from './errors.js';

const checkSchema = z.object({
  command: z.array(z.string().min(1).max(2000)).min(1).max(50),
  timeoutMs: z.number().int().min(100).max(3600000).default(120000),
}).strict();
const projectDefaultsSchema = z.object({
  checks: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), checkSchema).optional(),
  forbiddenExtensions: z.array(z.string().regex(/^\.[a-z0-9]+$/)).default(['.md', '.mdx', '.rst', '.adoc']),
  protectedPaths: z.array(z.string().min(1).max(500)).default([]),
}).strict();
export const configSchema = z.object({
  stateDir: z.string().min(1).default('.state'),
  executor: z.object({
    backend: z.literal('codex').default('codex'),
    command: z.string().min(1).default('codex'),
    model: z.string().min(1).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    profile: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(100).max(7200000).default(1800000),
    maxLogBytes: z.number().int().min(1024).max(100000000).default(20000000),
  }).strict().default({}),
  projectDefaults: projectDefaultsSchema.default({}),
  projects: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), z.object({
    path: z.string().min(1),
    checks: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), checkSchema),
    forbiddenExtensions: z.array(z.string().regex(/^\.[a-z0-9]+$/)).default(['.md', '.mdx', '.rst', '.adoc']),
    protectedPaths: z.array(z.string().min(1).max(500)).default([]),
  }).strict()).default({}),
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
  const raw = filename ? JSON.parse(await readFile(filename, 'utf8')) : {
    stateDir: process.env.AGENT_TASK_MCP_STATE_DIR ?? path.join(os.homedir(), '.local', 'state', 'agent-task-mcp'),
    executor: {
      ...(process.env.AGENT_TASK_MCP_COMMAND ? { command: process.env.AGENT_TASK_MCP_COMMAND } : {}),
      ...(process.env.AGENT_TASK_MCP_MODEL ? { model: process.env.AGENT_TASK_MCP_MODEL } : {}),
      ...(process.env.AGENT_TASK_MCP_REASONING_EFFORT ? { reasoningEffort: process.env.AGENT_TASK_MCP_REASONING_EFFORT } : {}),
      ...(process.env.AGENT_TASK_MCP_PROFILE ? { profile: process.env.AGENT_TASK_MCP_PROFILE } : {}),
    },
  };
  const config = configSchema.parse(raw);
  const directory = filename ? path.dirname(path.resolve(filename)) : process.cwd();
  config.stateDir = await canonicalPath(path.resolve(directory, config.stateDir));
  for (const project of Object.values(config.projects)) {
    project.path = await realpath(path.resolve(directory, project.path));
    requireCondition(!isWithin(project.path, config.stateDir) && !isWithin(config.stateDir, project.path),
      'STATE_OVERLAP', 'Keep state storage outside registered repositories.');
  }
  return config;
}
