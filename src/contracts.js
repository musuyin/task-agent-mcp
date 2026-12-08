import { z } from 'zod';

export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const modelSchema = z.string().trim().min(1).max(200);
export const reasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export const requirementSchema = z.object({
  id: identifier,
  target: z.string().trim().min(1).max(2000),
}).strict();
export const specificationSchema = z.object({
  goal: z.string().trim().min(1).max(8000),
  requirements: z.array(requirementSchema).min(1).max(100),
  constraints: z.array(z.string().trim().min(1).max(2000)).max(100).default([]),
}).strict().superRefine((spec, ctx) => {
  if (new Set(spec.requirements.map(item => item.id)).size !== spec.requirements.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Requirement IDs must be unique.' });
  }
});

export const taskListSchema = z.object({
  tasks: z.array(z.object({
    id: identifier,
    requirement_ids: z.array(identifier).min(1).max(100),
    action: z.string().trim().min(1).max(240),
    files: z.array(z.string().min(1).max(500)).max(100),
    status: z.enum(['done', 'not_done']),
  }).strict()).max(200),
}).strict();

export function outputSchema(requirementIds) {
  return {
    type: 'object', additionalProperties: false, required: ['tasks'],
    properties: { tasks: { type: 'array', maxItems: 200, items: {
      type: 'object', additionalProperties: false,
      required: ['id', 'requirement_ids', 'action', 'files', 'status'],
      properties: {
        id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
        requirement_ids: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', enum: requirementIds } },
        action: { type: 'string', minLength: 1, maxLength: 240 },
        files: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 500 } },
        status: { type: 'string', enum: ['done', 'not_done'] },
      },
    } } },
  };
}

export const acceptanceSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  check_run_ids: z.array(z.string().uuid()).min(1).max(100),
  findings: z.array(z.object({
    requirement_id: identifier,
    verdict: z.enum(['met', 'not_met', 'not_verified']),
    evidence: z.string().trim().min(1).max(4000),
  }).strict()).min(1).max(100),
}).strict();
