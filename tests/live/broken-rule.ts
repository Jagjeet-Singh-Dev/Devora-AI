/**
 * Live check, not part of `npm test`: it calls Claude and uses your plan or API credit.
 *
 *   node --import tsx tests/live/broken-rule.ts
 *
 * The Developer is scripted to break a module rule; only the Reviewer is real.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { sdkRunner, type AgentCall, type RunAgent } from '../../src/agents/runner.js';
import type { ReviewReport } from '../../src/agents/schemas.js';
import { loadConfig, repoDir } from '../../src/config.js';
import { savePolicy } from '../../src/harness/commands.js';
import type { Deps } from '../../src/orchestrator/context.js';
import { runTask } from '../../src/orchestrator/pipeline.js';
import { ollamaEmbedder } from '../../src/rag/embed.js';
import { RepoIndex } from '../../src/rag/index.js';
import { renderRuleFile, writeRuleFile } from '../../src/rulebook/index.js';
import { Store } from '../../src/store/db.js';
import { apiKey } from '../../src/vault/index.js';
import { fakeUi, tempRepo, write } from '../helpers.js';

const FILE = 'app/Billing/Invoice.php';
const RULE = 'no-float-money';
const HEAD = '<?php\n\nfinal class Invoice\n{\n';

const root = tempRepo({ [FILE]: `${HEAD}}\n` });
const dir = repoDir(root);
writeRuleFile(root, '.devora/rules/app-billing.md', renderRuleFile('Billing rules', ['app/Billing/**'],
  [{ name: RULE, rule: 'Money is held and calculated as integer cents, never as float.' }]));
savePolicy(dir, { allow: [], env: {}, secrets: [] });

const config = loadConfig();
const real = sdkRunner(config, root, config.auth === 'api-key' ? apiKey() : undefined);
const reviews: ReviewReport[] = [];

const run: RunAgent = async <T>(call: AgentCall<T>) => {
  const scripted = (output: unknown) => ({ output: call.schema.parse(output), totalCostUsd: 0, sessionId: 'scripted' });
  if (call.agent === 'cortex') {
    if (call.prompt.includes('Triage this')) {
      return scripted({ goal: 'Invoice total', type: 'feature', size: 'small', questions: [], path: [] });
    }
    if (call.prompt.includes('Summarize honestly')) {
      return scripted({ done: [], notDone: [], openFindings: [], commitMessage: 'x', prTitle: 'x', prBody: 'x', ruleProposal: null });
    }
    return scripted({
      explanation: 'Add Invoice::total.', steps: ['Add total to Invoice'],
      files: [FILE], agents: ['developer', 'reviewer'], testPlan: [], risks: [],
    });
  }
  if (call.agent === 'developer') {
    call.beforeWrite!(FILE);
    write(root, FILE, `${HEAD}    public function total(array $prices): float\n    {\n        return (float) array_sum($prices);\n    }\n}\n`);
    return scripted({ summary: 'Added total.', commandsRun: [], needsPlanChange: null });
  }
  const result = await real(call);
  if (call.agent === 'reviewer') reviews.push(result.output as ReviewReport);
  return result;
};

const { ui } = fakeUi([], ['approve']);
ui.info = console.log;
ui.show = (title, body) => console.log(`\n== ${title}\n${body}`);
const store = new Store();
const deps: Deps = {
  config, store, ui, run, root, repoDir: dir, repoId: 'broken-rule',
  index: new RepoIndex(root, path.join(dir, 'index'), ollamaEmbedder(config), config.embeddingModel), secret: () => undefined,
};

await runTask(deps, store.createSession(root), 'Add an invoice total.');

assert.ok(reviews[0]?.findings.some((f) => f.rule === RULE), 'the Reviewer did not name the broken rule');
console.log('PASS: the Reviewer reported the broken module rule by name.');
