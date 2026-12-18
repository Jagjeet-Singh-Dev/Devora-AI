import path from 'node:path';
import {
  AGENT_NAMES, Analysis, ChangeReport, ContextPack, Plan, QAReport, ReviewReport, Summary, Triage,
} from '../agents/schemas.js';
import { sessionDir } from '../config.js';
import { ChangeTracker } from '../harness/changes.js';
import { type CommandContext } from '../harness/commands.js';
import { verifyCitations } from '../harness/citations.js';
import { isSecretPath } from '../harness/files.js';
import * as git from '../harness/git.js';
import { removeTempTests, type ToolContext } from '../harness/tools.js';
import { addGlobalRule, GLOBAL_FILE } from '../rulebook/index.js';
import type { Session } from '../store/db.js';
import { Stopped, Task, type Deps } from './context.js';
import { acquireLock } from './lock.js';
import { clearLeftoverTests, ensureCommands, refreshIndex, toolContext } from './setup.js';

const json = (label: string, data: unknown) => `## ${label}\n${JSON.stringify(data, null, 2)}`;
const list = (title: string, items: string[]) => (items.length ? `${title}:\n${items.map((i) => `- ${i}`).join('\n')}` : '');
const DIFF_LIMIT = 150_000;
/** How many times findings go back to the Developer before they are reported to the user. */
const MAX_FIX_ROUNDS = 3;

const describe = (f: ReviewReport['findings'][number]) => `[${f.severity}] ${f.file}:${f.line} ${f.problem} Suggested fix: ${f.fix}${f.rule ? ` (breaks rule "${f.rule}")` : ''}`;

export async function runTask(deps: Deps, session: Session, request: string): Promise<void> {
  const branch = git.currentBranch(deps.root);
  const task = new Task(deps, session, deps.store.createTask(session.id, branch, request));
  if (!session.title) {
    session.title = request.slice(0, 60);
    deps.store.saveSession(session);
  }
  let state = 'failed';
  try {
    await refreshIndex(deps);
    if (!task.rules.length) deps.ui.info('No rules in this repo. Create them with: devora rules init');
    for (const rule of task.rules.filter((r) => r.file !== GLOBAL_FILE && !r.paths.length)) {
      deps.ui.info(`${rule.file} states no paths, so it never applies.`);
    }
    state = await pipeline(task, request, branch);
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    state = 'stopped';
    deps.ui.info(`Stopped. ${error.message}`);
  } finally {
    deps.store.updateTask(task.id, state, task.budget.spent);
    deps.ui.info(`Estimated cost: $${task.budget.spent.toFixed(2)}`);
  }
}

async function askAll(task: Task, questions: string[]): Promise<string> {
  let answers = '';
  for (const question of questions) answers += `\nQ: ${question}\nA: ${await task.deps.ui.text(question)}`;
  return answers;
}

const briefText = (pack: ContextPack) => [
  pack.brief,
  list('Files', pack.files.map((f) => `${f.path}:${f.lines} ${f.why}`)),
  list('Callers', pack.relatedCallers),
  list('Conventions', pack.conventions),
  list('Unknowns', pack.unknowns.map((u) => u.question)),
].filter(Boolean).join('\n');

const analysisText = (a: Analysis) => [
  a.explanation,
  `Cause: ${a.cause}`,
  list('Assumptions', a.assumptions),
  list('Questions', a.questions),
  list('Proposed plan', a.steps),
  `Recommendation: ${a.recommendation}`,
].filter(Boolean).join('\n\n');

const skippedAgents = (plan: Plan) => AGENT_NAMES.filter((a) => !plan.agents.includes(a)).join(', ') || 'none';

/** Triage, analysis and a plan the user approves. Nothing is changed here. */
async function makePlan(task: Task, request: string) {
  const tools = toolContext(task.deps);
  let brief = `## Request\n${request}`;
  let triage = await task.call('cortex', Triage, `${brief}\n\nTriage this request.`, { tools });
  if (triage.questions.length) {
    brief += `\n${await askAll(task, triage.questions)}`;
    triage = await task.call('cortex', Triage, `${brief}\n\nTriage again with these answers.`, { tools });
  }

  let analysis: Analysis | undefined;
  if (triage.path.includes('analyzer')) {
    const analyze = () => task.call('analyzer', Analysis, `${brief}\n\n${json('Triage', triage)}`, { tools });
    analysis = await analyze();
    task.touched = analysis.files;
    task.deps.ui.show('Analysis', analysisText(analysis));
    if (analysis.questions.length) {
      brief += `\n${await askAll(task, analysis.questions)}`;
      analysis = await analyze();
      task.touched = analysis.files;
      task.deps.ui.show('Analysis', analysisText(analysis));
    }
  }

  let feedback = '';
  for (;;) {
    const plan = await task.call('cortex', Plan, [
      brief, json('Triage', triage), json('Analysis', analysis ?? {}), feedback,
      'Write the plan. "agents" lists only the agents that still need to run after approval.',
    ].join('\n\n'), { tools });
    // The Analyzer has already run or been skipped; CORTEX does not decide that now.
    plan.agents = AGENT_NAMES.filter((a) => (a === 'analyzer' ? !!analysis : plan.agents.includes(a)));
    showPlan(task, plan, analysis);
    const choice = await task.deps.ui.select('Approve this plan?', [
      { value: 'approve', label: 'Approve' },
      { value: 'change', label: 'Ask for changes' },
      { value: 'cancel', label: 'Cancel' },
    ]);
    task.deps.store.audit(task.session.id, 'plan', plan.steps.join('; '), choice);
    if (choice === 'cancel') throw new Stopped('Plan not approved.');
    if (choice === 'approve') return { plan, brief };
    feedback = `## The user wants this changed\n${await task.deps.ui.text('What should change?')}`;
  }
}

function showPlan(task: Task, plan: Plan, analysis?: Analysis): void {
  task.deps.ui.show('Plan', [
    plan.explanation,
    list('Assumptions', analysis?.assumptions ?? []),
    list('Steps', plan.steps),
    list('Files', plan.files),
    list('Tests', plan.testPlan),
    list('Risks', plan.risks),
    `Agents: ${plan.agents.join(', ') || 'none'}`,
    `Skipped: ${skippedAgents(plan)}`,
  ].filter(Boolean).join('\n\n'));
}

/** Runs after approval. It only reads, so it needs no lock. */
async function gatherContext(task: Task, brief: string, plan: Plan) {
  if (!plan.agents.includes('context')) return { brief, context: undefined };
  task.touched = plan.files;
  const found = await task.call('context', ContextPack, `${brief}\n\n${json('Approved plan', plan)}`, { tools: toolContext(task.deps) });
  const context = verifyCitations(task.deps.root, found);
  task.deps.ui.show('Context', briefText(context));
  const blocking = context.unknowns.filter((u) => u.blocking).map((u) => u.question);
  if (blocking.length) brief += `\n${await askAll(task, blocking)}`;
  return { brief, context };
}

async function pipeline(task: Task, request: string, branch: string): Promise<string> {
  const { deps } = task;
  const approved = await makePlan(task, request);
  const { plan } = approved;
  const { brief, context } = await gatherContext(task, approved.brief, plan);
  if (!plan.agents.some((a) => a === 'developer' || a === 'reviewer' || a === 'qa')) return 'answered';

  let release = acquireLock(deps.repoDir, task.session.id);
  while (!release) {
    if (!(await deps.ui.confirm('Another session is editing or running code in this repo. Check again?'))) {
      throw new Stopped('The repository is in use by another session.');
    }
    release = acquireLock(deps.repoDir, task.session.id);
  }
  let ownsTempTests = false;
  try {
    ownsTempTests = await clearLeftoverTests(task);
    if (!ownsTempTests) throw new Stopped('Remove the folder and try again.');
    return await build(task, branch, brief, plan, context);
  } finally {
    if (ownsTempTests) removeTempTests(deps.root);
    release();
  }
}

/** Developer, Reviewer and QA with a limited number of fix rounds, then commit, push and PR. */
async function build(task: Task, branch: string, brief: string, approved: Plan, context?: ContextPack): Promise<string> {
  const { deps } = task;
  let plan = approved;
  const tracker = new ChangeTracker(deps.root, path.join(sessionDir(task.session.id), 'baseline', task.id));
  const develops = plan.agents.includes('developer');
  const tools: ToolContext = toolContext(deps);

  if (plan.agents.includes('developer') || plan.agents.includes('qa')) {
    const policy = await ensureCommands(task);
    if (policy) tools.commands = commandContext(task, policy);
  }

  const guard = () => {
    if (tools.fatal) throw new Stopped(tools.fatal.message);
    if (git.currentBranch(deps.root) !== branch) throw new Stopped(`The branch changed from ${branch}.`);
  };
  const diff = () => (develops ? tracker.diff() : git.gitRead(deps.root, 'diff')).slice(0, DIFF_LIMIT);
  // The planned files and whatever really changed decide which module rules apply.
  const touch = () => {
    task.touched = [...plan.files, ...(develops ? tracker.changedFiles() : git.dirtyFiles(deps.root))];
  };

  let findings = '';
  let change: ChangeReport | undefined;
  let review: ReviewReport | undefined;
  let qa: QAReport | undefined;
  let open: string[] = [];

  for (let round = 0; ; round++) {
    guard();
    if (round) deps.ui.info(`Fix round ${round} of ${MAX_FIX_ROUNDS}.`);
    qa = undefined;
    const base = [brief, json('Approved plan', plan)];
    touch();
    if (develops) {
      change = await task.call('developer', ChangeReport, [...base, json('Context', context ?? {}), findings].join('\n\n'),
        { tools, beforeWrite: (file) => tracker.snapshot(file) });
      guard();
      if (change.needsPlanChange) {
        deps.ui.show('The plan needs to change', change.needsPlanChange);
        const next = await task.call('cortex', Plan, `${json('Old plan', plan)}\n\nThe Developer says: ${change.needsPlanChange}\nRevise the plan.`,
          { tools: toolContext(deps) });
        showPlan(task, next);
        if (!(await task.approve('plan', 'Approve the revised plan?'))) throw new Stopped('Revised plan not approved. Changes so far are still in your working tree.');
        plan = next;
        round--; // a plan change is not a fix round
        continue;
      }
      await refreshIndex(deps);
      touch();
    }

    const problems: string[] = [];
    if (plan.agents.includes('reviewer')) {
      review = await task.call('reviewer', ReviewReport, [...base, `## Diff\n${diff()}`].join('\n\n'), { tools: toolContext(deps) });
      // A broken rule goes back to the Developer whatever the verdict says.
      const names = new Set(task.applicable().flatMap((r) => r.rules));
      const broken = [...new Set(review.findings.flatMap((f) => (f.rule && names.has(f.rule) ? [f.rule] : [])))];
      if (broken.length) deps.ui.show('Broken rules', broken.join('\n'));
      if (broken.length || review.verdict === 'changes_requested') problems.push(json('Review findings to fix', review.findings));
    }
    if (!problems.length && plan.agents.includes('qa')) {
      // QA asks before every command, including the ones the Developer may run unasked.
      const commands = tools.commands;
      if (commands) tools.commands = { ...commands, askAlways: true };
      qa = await task.call('qa', QAReport, [...base, json('Review', review ?? {}), `## Diff\n${diff()}`].join('\n\n'), { tools });
      tools.commands = commands;
      removeTempTests(deps.root);
      guard();
      const failed = qa.cases.filter((c) => !c.pass);
      if (qa.verdict === 'fail' || failed.length) problems.push(json('Failed QA cases to fix', failed));
    }

    // Findings on an approved review are not sent back, but the user still hears about them.
    open = [
      ...(review?.findings.map(describe) ?? []),
      ...(qa?.cases.filter((c) => !c.pass).map((c) => `[QA] ${c.name}: expected ${c.expected}, got ${c.actual}`) ?? []),
    ];
    if (!problems.length) break;
    findings = problems.join('\n\n');
    deps.ui.show('Problems found', findings);
    if (!develops || round === MAX_FIX_ROUNDS) break;
  }
  if (open.length) deps.ui.show('Still open', list('Findings', open));

  const summary = await task.call('cortex', Summary, [
    json('Plan', plan), json('Change report', change ?? {}), json('Review', review ?? {}), json('QA', qa ?? {}),
    'Summarize honestly, including what was not done or not tested.',
  ].join('\n\n'), { tools: toolContext(deps) });
  deps.ui.show('Summary', [
    list('Done', summary.done), list('Not done', summary.notDone), `Skipped agents: ${skippedAgents(plan)}`,
    list('QA cases', qa?.cases.map((c) => `${c.pass ? 'pass' : 'FAIL'}: ${c.name}`) ?? []),
    list('Not tested', qa?.notRun ?? []), list('Open findings', open),
  ].filter(Boolean).join('\n\n'));

  guard();
  const state = develops ? await deliver(task, tracker, branch, plan, summary, open) : 'reviewed';
  // After the commit, so a new rule is never part of the task's own changes.
  const proposal = summary.ruleProposal;
  if (proposal) {
    deps.ui.show('Proposed rule', `${proposal.name}: ${proposal.rule}`);
    if (await task.approve('rulebook', `Add it to ${GLOBAL_FILE}?`)) addGlobalRule(deps.root, proposal);
  }
  return state;
}

function commandContext(task: Task, policy: NonNullable<CommandContext['policy']>): CommandContext {
  const { deps } = task;
  const secrets: Record<string, string> = {};
  for (const name of policy.secrets) {
    const value = deps.secret(deps.repoId, name);
    if (value) secrets[name] = value;
  }
  return {
    root: deps.root, policy, secrets, ui: deps.ui,
    audit: (detail, decision) => deps.store.audit(task.session.id, 'command', detail, decision),
    log: (command, output) => task.save('command.log', `${command}\n${output}`),
  };
}

/** Each of commit, push and pull request needs its own approval. */
async function deliver(task: Task, tracker: ChangeTracker, branch: string, plan: Plan, summary: Summary, open: string[]): Promise<string> {
  const { deps } = task;
  const changed = tracker.changedFiles();
  const skipped = changed.filter((f) => isSecretPath(f) || git.isIgnored(deps.root, f));
  const files = changed.filter((f) => !skipped.includes(f));
  if (!files.length) {
    deps.ui.info('No files to commit.');
    return 'done';
  }
  const mixed = files.filter((f) => tracker.dirtyAtStart.has(f));
  const unplanned = files.filter((f) => !plan.files.includes(f));
  deps.ui.show('Diff', tracker.diff());
  deps.ui.show(`Commit to ${branch}`, [
    summary.commitMessage,
    list('Files', files),
    list('WARNING, these had your own uncommitted edits, which would be committed too', mixed),
    list('Changed but not in the plan', unplanned),
    list('Changed but left out (secret or ignored)', skipped),
    list('Open findings', open),
  ].filter(Boolean).join('\n\n'));
  if (!(await task.approve('commit', 'Commit these files?'))) {
    deps.ui.info('Not committed. The changes are in your working tree.');
    return 'uncommitted';
  }
  if (git.currentBranch(deps.root) !== branch) throw new Stopped(`The branch changed from ${branch}.`);
  git.commit(deps.root, files, summary.commitMessage);

  if (!(await task.approve('push', `Push ${branch} to ${git.remoteFor(deps.root, branch)}?`))) return 'committed';
  try {
    git.push(deps.root, branch);
    deps.ui.show('Pull request', `${summary.prTitle}\n\n${summary.prBody}`);
    if (!(await task.approve('pr', 'Open this pull request?'))) return 'pushed';
    deps.ui.info(git.createPr(deps.root, summary.prTitle, summary.prBody));
    return 'pr';
  } catch (error) {
    throw new Stopped(`The commit is in place, but: ${(error as Error).message}`);
  }
}

