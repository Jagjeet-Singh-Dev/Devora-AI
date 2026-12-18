import { z } from 'zod';

export const AGENT_NAMES = ['context', 'analyzer', 'developer', 'reviewer', 'qa'] as const;
export type StepName = (typeof AGENT_NAMES)[number];

export const Triage = z.object({
  goal: z.string(),
  type: z.enum(['bug', 'feature', 'refactor', 'question']),
  size: z.enum(['small', 'normal', 'large']),
  questions: z.array(z.string()).describe('Only questions whose answers would change the plan'),
  path: z.array(z.enum(AGENT_NAMES)),
});

export const ContextPack = z.object({
  brief: z.string().describe('A few sentences for CORTEX, citing code as path:start-end'),
  files: z.array(z.object({ path: z.string(), lines: z.string().describe('A line or range in the live file, such as 12 or 12-40'), why: z.string() })),
  relatedCallers: z.array(z.string()),
  conventions: z.array(z.string()),
  unknowns: z.array(z.object({ question: z.string(), blocking: z.boolean() })),
});

export const Analysis = z.object({
  explanation: z.string().describe('The problem in plain language'),
  cause: z.string(),
  assumptions: z.array(z.string()).describe('What you took as true without confirming it'),
  questions: z.array(z.string()).describe('Only questions whose answers would change the plan'),
  options: z.array(z.string()),
  recommendation: z.string(),
  steps: z.array(z.string()).describe('The proposed plan, in order'),
  files: z.array(z.string()).describe('Repo paths you expect to change'),
  risks: z.array(z.string()),
});

export const Plan = z.object({
  explanation: z.string(),
  steps: z.array(z.string()),
  files: z.array(z.string()),
  agents: z.array(z.enum(AGENT_NAMES)),
  testPlan: z.array(z.string()),
  risks: z.array(z.string()),
});

export const ChangeReport = z.object({
  summary: z.string(),
  commandsRun: z.array(z.string()),
  needsPlanChange: z.string().nullable().describe('Why the approved plan is not enough, or null'),
});

export const ReviewReport = z.object({
  verdict: z.enum(['approved', 'changes_requested']),
  findings: z.array(z.object({
    severity: z.enum(['high', 'medium', 'low']),
    file: z.string(),
    line: z.number().int(),
    problem: z.string(),
    fix: z.string(),
    rule: z.string().nullable().describe('Exact name of the broken rule, or null'),
  })),
});

export const QAReport = z.object({
  verdict: z.enum(['pass', 'fail']),
  cases: z.array(z.object({ name: z.string(), steps: z.string(), expected: z.string(), actual: z.string(), pass: z.boolean() })),
  notRun: z.array(z.string()),
});

export const Summary = z.object({
  done: z.array(z.string()),
  notDone: z.array(z.string()),
  openFindings: z.array(z.string()),
  commitMessage: z.string(),
  prTitle: z.string(),
  prBody: z.string(),
  ruleProposal: z.object({ name: z.string(), rule: z.string() }).nullable()
    .describe('A rule to add to the global rules, with a short kebab-case name, or null'),
});

const Rules = z.array(z.object({ name: z.string(), rule: z.string() }));
export const RuleDraft = z.object({
  global: Rules,
  modules: z.array(z.object({ folder: z.string(), rules: Rules })),
  questions: z.array(z.string()),
});

export type Triage = z.infer<typeof Triage>;
export type ContextPack = z.infer<typeof ContextPack>;
export type Analysis = z.infer<typeof Analysis>;
export type Plan = z.infer<typeof Plan>;
export type ChangeReport = z.infer<typeof ChangeReport>;
export type ReviewReport = z.infer<typeof ReviewReport>;
export type QAReport = z.infer<typeof QAReport>;
export type Summary = z.infer<typeof Summary>;
