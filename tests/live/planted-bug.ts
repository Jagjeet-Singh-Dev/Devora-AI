/**
 * Live check, not part of `npm test`: it calls Claude and uses your plan or API credit.
 *
 *   node --import tsx tests/live/planted-bug.ts
 *
 * The first Developer turn is replaced by code with a planted N+1 query. The Reviewer and every
 * later Developer turn are real. CORTEX is scripted and QA is off.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const FILE = 'src/OrderReport.php';
const HEAD = `<?php

final class OrderReport
{
    public function __construct(private PDO $db) {}
`;
const PLANTED = `${HEAD}
    /** @param int[] $customerIds  @return array<int, int> order count by customer id */
    public function countsFor(array $customerIds): array
    {
        $counts = [];
        foreach ($customerIds as $id) {
            $query = $this->db->prepare('SELECT COUNT(*) FROM orders WHERE customer_id = ?');
            $query->execute([$id]);
            $counts[$id] = (int) $query->fetchColumn();
        }
        return $counts;
    }
}
`;

const root = tempRepo({
  [FILE]: `${HEAD}}\n`,
  'src/dashboard.php': '<?php\n// Runs on every page view, with up to 5000 customer ids.\n$counts = (new OrderReport($db))->countsFor($customerIds);\n',
});
const dir = repoDir(root);
writeRuleFile(root, '.devora/rules/global.md', renderRuleFile('Global rules', ['**'],
  [{ name: 'prepared-statements', rule: 'Database access uses PDO with prepared statements.' }]));
savePolicy(dir, { allow: [], env: {}, secrets: [] });

const config = loadConfig();
const real = sdkRunner(config, root, config.auth === 'api-key' ? apiKey() : undefined);
const reviews: ReviewReport[] = [];
let developerTurns = 0;

const run: RunAgent = async <T>(call: AgentCall<T>) => {
  const scripted = (output: unknown) => ({ output: call.schema.parse(output), totalCostUsd: 0, sessionId: 'scripted' });
  if (call.agent === 'cortex') {
    if (call.prompt.includes('Triage this')) {
      return scripted({ goal: 'Order counts per customer', type: 'feature', size: 'small', questions: [], path: [] });
    }
    if (call.prompt.includes('Summarize honestly')) {
      return scripted({ done: [], notDone: [], openFindings: [], commitMessage: 'x', prTitle: 'x', prBody: 'x', ruleProposal: null });
    }
    return scripted({
      explanation: 'Add OrderReport::countsFor, used by the dashboard.', steps: ['Add countsFor to OrderReport'],
      files: [FILE], agents: ['developer', 'reviewer'], testPlan: [], risks: [],
    });
  }
  if (call.agent === 'developer' && ++developerTurns === 1) {
    call.beforeWrite!(FILE);
    write(root, FILE, PLANTED);
    return scripted({ summary: 'Added countsFor.', commandsRun: [], needsPlanChange: null });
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
  config, store, ui, run, root, repoDir: dir, repoId: 'planted-bug',
  index: new RepoIndex(root, path.join(dir, 'index'), ollamaEmbedder(config), config.embeddingModel), secret: () => undefined,
};

await runTask(deps, store.createSession(root), 'Add order counts per customer for the dashboard.');

const fixed = readFileSync(path.join(root, FILE), 'utf8');
console.log(`\n== Final ${FILE}\n${fixed}`);
assert.equal(reviews[0]?.verdict, 'changes_requested', 'the Reviewer did not flag the planted bug');
assert.ok(reviews[0].findings.some((f) => f.file.endsWith('OrderReport.php')), 'no finding on the planted file');
assert.equal(reviews.at(-1)?.verdict, 'approved', 'the loop ended with the Reviewer still not satisfied');
assert.match(fixed, /GROUP BY/i, 'expected one grouped query in place of the loop');
console.log('PASS: the Reviewer found the planted bug and the Developer fixed it.');
