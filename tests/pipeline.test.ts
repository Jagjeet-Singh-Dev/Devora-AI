import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentCall, RunAgent } from '../src/agents/runner.js';
import { loadConfig, repoDir } from '../src/config.js';
import { savePolicy } from '../src/harness/commands.js';
import type { Deps } from '../src/orchestrator/context.js';
import { runTask } from '../src/orchestrator/pipeline.js';
import { RepoIndex } from '../src/rag/index.js';
import { renderRuleFile, writeRuleFile } from '../src/rulebook/index.js';
import { Store } from '../src/store/db.js';
import { fakeUi, gitIn, temp, tempRepo, write } from './helpers.js';

process.env.DEVORA_HOME = temp();

const plan = {
  explanation: 'e', steps: ['s'], files: ['src/a.php'], agents: ['developer', 'reviewer', 'qa'], testPlan: [], risks: [],
};
const passing = { verdict: 'pass', cases: [], notRun: [] };
const summary = { done: ['x'], notDone: [], openFindings: [], commitMessage: 'Change a', prTitle: 't', prBody: 'b', ruleProposal: null };

function fakeAgents(root: string, overrides: { qa?: object[]; cost?: number } = {}) {
  const calls: string[] = [];
  const run: RunAgent = async <T>(call: AgentCall<T>) => {
    calls.push(call.agent);
    let output: unknown;
    if (call.agent === 'developer') {
      call.beforeWrite!('src/a.php');
      write(root, 'src/a.php', `<?php // ${calls.length}\n`);
      output = { summary: 's', commandsRun: [], needsPlanChange: null };
    } else if (call.agent === 'reviewer') output = { verdict: 'approved', findings: [] };
    else if (call.agent === 'qa') output = overrides.qa?.shift() ?? passing;
    else if (call.prompt.includes('Triage this')) output = { goal: 'g', type: 'bug', size: 'small', questions: [], path: [] };
    else if (call.prompt.includes('Summarize honestly')) output = summary;
    else output = plan;
    return { output: call.schema.parse(output), totalCostUsd: overrides.cost ?? 0.1, sessionId: 'sdk' };
  };
  return { run, calls };
}

function setup(yes: RegExp[], choices: string[], qa?: object[], cost?: number) {
  const root = tempRepo({ 'src/a.php': '<?php\n' });
  const dir = repoDir(root);
  writeRuleFile(root, '.devora/rules/global.md', renderRuleFile('Global', ['**'], [{ name: 'a-rule', rule: 'r' }]));
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'rules');
  savePolicy(dir, { allow: [], env: {}, secrets: [] });
  const { ui, asked } = fakeUi(yes, choices);
  const { run, calls } = fakeAgents(root, { qa, cost });
  const store = new Store();
  const deps: Deps = {
    config: loadConfig(), store, ui, run, root, repoDir: dir, repoId: 'id',
    index: new RepoIndex(root, path.join(dir, 'index'), async (texts) => texts.map(() => [1, 0, 0])), secret: () => undefined,
  };
  return { deps, calls, asked, root, session: store.createSession(root) };
}

const commits = (root: string) => gitIn(root, 'log', '--oneline').trim().split('\n').length;

test('nothing is edited when the plan is not approved', async () => {
  const t = setup([], ['cancel']);
  await runTask(t.deps, t.session, 'fix it');
  assert.ok(!t.calls.includes('developer'));
  assert.equal(readFileSync(path.join(t.root, 'src/a.php'), 'utf8'), '<?php\n');
  assert.equal(existsSync(path.join(t.deps.repoDir, 'lock')), false);
});

test('approved plan runs the agents; a refused commit leaves history alone', async () => {
  const t = setup([], ['approve']);
  await runTask(t.deps, t.session, 'fix it');
  assert.deepEqual(t.calls.filter((c) => ['developer', 'reviewer', 'qa'].includes(c)), ['developer', 'reviewer', 'qa']);
  assert.equal(commits(t.root), 2);
  assert.ok(t.asked.some((q) => /Commit these/.test(q)));
  assert.ok(!t.asked.some((q) => /Push/.test(q)));
  assert.equal(existsSync(path.join(t.deps.repoDir, 'lock')), false);
});

test('an approved commit contains only the task\'s files, and push is asked separately', async () => {
  const t = setup([/Commit these/], ['approve']);
  write(t.root, 'user.txt', 'mine\n');
  await runTask(t.deps, t.session, 'fix it');
  assert.equal(commits(t.root), 3);
  assert.equal(gitIn(t.root, 'show', '--name-only', '--format=').trim(), 'src/a.php');
  assert.ok(t.asked.some((q) => /Push main/.test(q)));
});

test('a QA failure sends the work back at most three times', async () => {
  const fail = { verdict: 'fail', cases: [{ name: 'n', steps: 's', expected: 'e', actual: 'a', pass: false }], notRun: [] };
  const t = setup([], ['approve'], [fail, fail, fail, fail]);
  await runTask(t.deps, t.session, 'fix it');
  assert.equal(t.calls.filter((c) => c === 'developer').length, 4);
  assert.equal(commits(t.root), 2);
});

test('reaching the budget asks, and refusing stops the task', async () => {
  const t = setup([], ['approve'], undefined, 6);
  await runTask(t.deps, t.session, 'fix it');
  assert.equal(t.calls.length, 1);
  assert.ok(t.asked.some((q) => /Spent about/.test(q)));
});

test('the analyzer runs before approval, its questions are asked, and context runs after', async () => {
  const t = setup([], ['approve']);
  const events: string[] = [];
  const analysis = {
    explanation: 'e', cause: 'c', assumptions: ['a'], questions: ['Which one?'], options: [], recommendation: 'r',
    steps: ['s'], files: ['src/a.php'], risks: [],
  };
  const run = t.deps.run;
  t.deps.run = async <T>(call: AgentCall<T>) => {
    events.push(call.agent);
    const scripted = (output: unknown) => ({ output: call.schema.parse(output), totalCostUsd: 0, sessionId: 'sdk' });
    if (call.agent === 'analyzer') return scripted(analysis);
    if (call.agent === 'context') return scripted({ brief: 'b', files: [], relatedCallers: [], conventions: [], unknowns: [] });
    if (call.prompt.includes('Triage this')) {
      return scripted({ goal: 'g', type: 'bug', size: 'normal', questions: [], path: ['analyzer'] });
    }
    if (call.prompt.includes('Write the plan')) return scripted({ ...plan, agents: ['context', 'developer'] });
    return run(call);
  };
  const { select, text } = t.deps.ui;
  t.deps.ui.select = async (question, options) => { events.push('approval'); return select(question, options); };
  t.deps.ui.text = async (question) => { events.push(question); return text(question); };
  await runTask(t.deps, t.session, 'fix it');
  assert.deepEqual(events.filter((e) => e !== 'cortex'),
    ['analyzer', 'Which one?', 'analyzer', 'approval', 'context', 'developer']);
});
