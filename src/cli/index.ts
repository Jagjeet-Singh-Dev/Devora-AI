#!/usr/bin/env node
import path from 'node:path';
import { password } from '@clack/prompts';
import { Command } from 'commander';
import { accountLogin, accountLogout, signedIn } from '../agents/account.js';
import { sdkRunner } from '../agents/runner.js';
import { loadConfig, repoDir, repoId, saveConfig } from '../config.js';
import { dirtyFiles, repoRoot } from '../harness/git.js';
import { Task, type Deps } from '../orchestrator/context.js';
import { runTask } from '../orchestrator/pipeline.js';
import { initRules, refreshIndex } from '../orchestrator/setup.js';
import { ollamaEmbedder } from '../rag/embed.js';
import { RepoIndex } from '../rag/index.js';
import { applicableRules, loadRules } from '../rulebook/index.js';
import { Store, type Session } from '../store/db.js';
import { API_KEY, apiKey, getSecret, removeSecret, setSecret } from '../vault/index.js';
import { doctor } from './doctor.js';
import { terminalUi as ui } from './ui.js';

const config = loadConfig();
const store = new Store();

const openIndex = (root: string) =>
  new RepoIndex(root, path.join(repoDir(root), 'index'), ollamaEmbedder(config), config.embeddingModel);

function openRepo(): Deps {
  const root = repoRoot(process.cwd());
  const account = config.auth === 'account';
  const key = account ? undefined : apiKey();
  if (account && !signedIn()) throw new Error('Not signed in. Run: devora login');
  if (!account && !key) throw new Error(`No API key. Run: devora login, or devora vault set ${API_KEY} --global`);
  const dir = repoDir(root);
  return {
    config, store, ui, root, repoDir: dir, repoId: repoId(root),
    run: sdkRunner(config, root, key),
    index: openIndex(root),
    secret: getSecret,
  };
}

/** For commands outside a chat, so no empty session is stored. */
const maintenance = (deps: Deps) =>
  new Task(deps, { id: 'maintenance', repo: deps.root, title: '', cortexSession: null, cortexCost: 0, created: '' }, 'maintenance');

async function chat(deps: Deps, session: Session): Promise<void> {
  ui.info(`Session ${session.id} in ${deps.root}. Type a task, or "exit".`);
  try {
    await refreshIndex(deps);
  } catch (error) {
    ui.info(`Index not updated: ${(error as Error).message}`);
  }
  for (;;) {
    let request: string;
    try {
      request = await ui.text('Task');
    } catch {
      return;
    }
    if (request === 'exit') return;
    if (!request) continue;
    try {
      await runTask(deps, session, request);
    } catch (error) {
      ui.info(`Task failed: ${(error as Error).message}`);
    }
  }
}

const program = new Command('devora').description('Local AI software development agents');

program.action(async () => {
  const deps = openRepo();
  await chat(deps, store.createSession(deps.root));
});

program.command('login').description('sign in with your Claude account and use it')
  .option('--api-key', 'switch back to the API key').action((options: { apiKey?: boolean }) => {
    if (options.apiKey) {
      saveConfig({ auth: 'api-key' });
      return console.log(`Using the API key. Set it with: devora vault set ${API_KEY} --global`);
    }
    if (!signedIn()) accountLogin();
    saveConfig({ auth: 'account' });
    console.log('Using your Claude account. Usage counts against your plan; dollar costs shown are estimates.');
  });

program.command('logout').description('sign out of the Claude account').action(() => {
  accountLogout();
  saveConfig({ auth: 'api-key' });
});

program.command('resume [id]').description('continue a session').action(async (id?: string) => {
  const deps = openRepo();
  const session = id ? store.session(id) : store.sessions(deps.root)[0];
  if (!session || session.repo !== deps.root) throw new Error('No such session in this repository.');
  await chat(deps, session);
});

program.command('sessions').description('list sessions').action(() => {
  for (const s of store.sessions()) console.log(`${s.id}  ${s.created.slice(0, 16)}  ${s.repo}  ${s.title}`);
});

// The index is local, so neither command needs a sign-in.
const indexCommand = program.command('index').description('update the index of this repo').action(async () => {
  const index = openIndex(repoRoot(process.cwd()));
  await refreshIndex({ index, ui });
  const { changed, removed } = index.stale();
  if (!changed.length && !removed.length) return ui.info('The index is up to date.');
  ui.info(`${changed.length + removed.length} file(s) still to index. Check: devora doctor`);
  process.exitCode = 1;
});
indexCommand.command('status').description('show what is indexed and what has changed since').action(() => {
  const status = openIndex(repoRoot(process.cwd())).status();
  console.log(`Indexed: ${status.files} files, ${status.chunks} chunks`);
  console.log(`Last update: ${status.updated || 'never'}`);
  for (const file of status.changed) console.log(`  changed or new: ${file}`);
  for (const file of status.removed) console.log(`  deleted: ${file}`);
  if (!status.changed.length && !status.removed.length) console.log('Up to date.');
});

const rules = program.command('rules').description("the repo's rules in .devora/rules/");
rules.command('init').description('draft the missing rule files').action(async () => {
  await initRules(maintenance(openRepo()));
});
// No sign-in or index is needed to list rules.
rules.command('list [files...]').description('show what applies to these files, or to your uncommitted changes')
  .action((files: string[]) => {
    const root = repoRoot(process.cwd());
    const all = loadRules(root);
    if (!all.length) return console.log('No rules. Create them with: devora rules init');
    const targets = files.length ? files.map((file) => path.resolve(file)) : dirtyFiles(root);
    const applies = new Set(applicableRules(root, all, targets));
    for (const rule of all) {
      console.log(`${applies.has(rule) ? '*' : ' '} ${rule.file}  [${rule.paths.join(', ') || 'no paths'}]`);
      for (const name of rule.rules) console.log(`      ${name}`);
    }
    console.log(`\n* applies to ${files.length ? files.join(', ') : `${targets.length} uncommitted file(s)`}`);
  });

const vault = program.command('vault').description('secrets in the OS keyring');
const scopeOf = (global?: boolean) => (global ? 'global' : repoId(repoRoot(process.cwd())));

vault.command('set <name>').option('--global', 'not tied to this repo').action(async (name: string, o: { global?: boolean }) => {
  const value = await password({ message: `Value of ${name}` });
  if (typeof value !== 'string' || !value) return;
  const scope = scopeOf(o.global);
  setSecret(scope, name, value);
  store.addSecretName(scope, name);
  ui.info(`Saved ${name}. To pass it to commands, add its name to "secrets" in this repo's commands.json.`);
});
vault.command('list').option('--global').action((o: { global?: boolean }) => {
  console.log(store.secretNames(scopeOf(o.global)).join('\n') || '(none)');
});
vault.command('remove <name>').option('--global').action((name: string, o: { global?: boolean }) => {
  const scope = scopeOf(o.global);
  removeSecret(scope, name);
  store.removeSecretName(scope, name);
});

program.command('doctor').description('check prerequisites').action(async () => {
  if (!(await doctor(config))) process.exitCode = 1;
});

program.parseAsync().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
