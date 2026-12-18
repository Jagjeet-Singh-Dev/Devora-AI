import { existsSync } from 'node:fs';
import path from 'node:path';
import { RuleDraft } from '../agents/schemas.js';
import { loadPolicy, savePolicy, type CommandPolicy } from '../harness/commands.js';
import { removeTempTests, search, TEMP_TESTS, type ToolContext } from '../harness/tools.js';
import { repoFiles } from '../rag/index.js';
import {
  DRAFT_REQUEST, findModules, GLOBAL_FILE, renderRuleFile, writeRuleFile,
} from '../rulebook/index.js';
import { summarizer, type Deps, type Task } from './context.js';

export const toolContext = (deps: Deps): ToolContext => ({ root: deps.root, index: deps.index, embed: deps.embed });

export async function refreshIndex(task: Task): Promise<void> {
  const { deps } = task;
  const { index, ui } = deps;
  const first = index.isEmpty();
  let summarize: boolean = true;
  if (first) {
    const { changed } = index.stale();
    summarize = await task.approve('index',
      `First index of this repo: ${changed.length} files. Summarize them with Haiku (up to $${deps.config.indexBudgetUsd})? "No" indexes without summaries.`);
  }
  const limit = first ? deps.config.indexBudgetUsd : Math.max(0, task.budget.remaining);
  const onCost = first ? undefined : (usd: number) => (task.budget.spent += usd);
  const result = await index.update({
    summarize: summarize ? summarizer(deps, limit, onCost) : undefined,
    embed: deps.embed,
    warn: (message) => ui.info(message),
  });
  if (result.changed || result.removed) ui.info(`Index: ${result.changed} updated, ${result.removed} removed.`);
}

/** Drafts the missing rule files and writes them after approval. Existing files are never touched. */
export async function initRules(task: Task): Promise<void> {
  const { deps } = task;
  const { root, ui } = deps;
  const modules = findModules(repoFiles(root));
  const missing = (file: string) => !existsSync(path.join(root, file));
  const wanted = modules.filter((m) => missing(m.file));
  if (!missing(GLOBAL_FILE) && !wanted.length) return ui.info('All rule files already exist.');

  const draft = await task.call('context', RuleDraft,
    `${DRAFT_REQUEST}\n\nModule folders:\n${wanted.map((m) => m.folder).join('\n') || '(none)'}`,
    { tools: toolContext(deps) });
  const files = wanted.map((m) => ({
    file: m.file,
    content: renderRuleFile(`Rules for ${m.folder}`, [`${m.folder}/**`],
      draft.modules.find((d) => d.folder.replace(/\/$/, '') === m.folder)?.rules ?? []),
  }));
  if (missing(GLOBAL_FILE)) files.unshift({ file: GLOBAL_FILE, content: renderRuleFile('Global rules', ['**'], draft.global) });

  for (const { file, content } of files) ui.show(file, content);
  if (draft.questions.length) ui.show('Inconsistencies found', draft.questions.join('\n'));
  if (!(await task.approve('rulebook', `Write these ${files.length} rule files?`))) return;
  for (const { file, content } of files) writeRuleFile(root, file, content);
  ui.info('Saved. Edit them any time, and commit them with your code.');
}

async function detectCommands(deps: Deps): Promise<string[][]> {
  const found: string[][] = [['php', '-l']];
  // vendor/ is not indexed, so look on disk.
  for (const tool of ['phpunit', 'pest', 'phpstan']) {
    if (existsSync(path.join(deps.root, 'vendor/bin', tool))) found.push([`vendor/bin/${tool}`]);
  }
  if ((await search(toolContext(deps), 'files', 'composer.json')).includes('composer.json')) found.push(['composer', 'validate']);
  return found;
}

const parseEnv = (input: string) =>
  Object.fromEntries(input.split(',').map((pair) => pair.trim()).filter((pair) => /^\w+=/.test(pair))
    .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

/** First run in a repo: the user approves the command list and the test environment. */
export async function ensureCommands(task: Task): Promise<CommandPolicy | undefined> {
  const { deps } = task;
  const existing = loadPolicy(deps.repoDir);
  if (existing) return existing;

  const allow = await detectCommands(deps);
  deps.ui.show('Commands that would run without asking', allow.map((argv) => argv.join(' ')).join('\n'));
  const listed = await task.approve('commands', 'Allow these without asking each time?');
  const env = parseEnv(await deps.ui.text(
    'Variables for test runs, e.g. DB_DATABASE=app_test,APP_ENV=testing (empty: the repo\'s own configuration)'));
  const secrets = deps.store.secretNames(deps.repoId);
  deps.ui.show('Test environment', [
    Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') || 'No variables: tests use whatever database the repo is configured for.',
    secrets.length ? `Vault secrets passed to commands: ${secrets.join(', ')}` : '',
    'Tests can erase the database they connect to.',
  ].filter(Boolean).join('\n'));
  if (!(await task.approve('test-environment', 'Run commands with this environment?'))) return undefined;

  const policy = { allow: listed ? allow : [], env, secrets };
  savePolicy(deps.repoDir, policy);
  return policy;
}

/** Temporary tests left by an interrupted run are only removed with permission. */
export async function clearLeftoverTests(task: Task): Promise<boolean> {
  if (!existsSync(path.join(task.deps.root, TEMP_TESTS))) return true;
  if (!(await task.approve('delete', `${TEMP_TESTS}/ already exists. Delete it?`))) return false;
  removeTempTests(task.deps.root);
  return true;
}
