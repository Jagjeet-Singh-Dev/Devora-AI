import assert from 'node:assert/strict';
import { existsSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { agentOptions } from '../src/agents/runner.js';
import { Triage } from '../src/agents/schemas.js';
import { loadConfig } from '../src/config.js';
import { ChangeTracker } from '../src/harness/changes.js';
import { GitStateChanged, riskOf, runCommand, type CommandContext } from '../src/harness/commands.js';
import { checkPath } from '../src/harness/files.js';
import { refusal } from '../src/harness/policy.js';
import { writeTempTest } from '../src/harness/tools.js';
import { acquireLock } from '../src/orchestrator/lock.js';
import { fakeUi, temp, tempRepo, write } from './helpers.js';

process.env.DEVORA_HOME = temp();

test('paths outside the repo, secrets and .git are blocked', () => {
  const root = tempRepo({ 'src/a.php': '<?php', '.env': 'X=1' });
  const outside = temp();
  write(outside, 'x', 'x');
  symlinkSync(outside, path.join(root, 'link'));
  symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.txt'));

  assert.equal(checkPath(root, 'src/a.php', 'read'), 'src/a.php');
  for (const file of ['../x', '/etc/passwd', 'link/x', 'link/new', '.env', 'innocent.txt', 'config/server.pem']) {
    assert.throws(() => checkPath(root, file, 'read'), file);
  }
  assert.throws(() => checkPath(root, '.git/config', 'write'));
});

test('the policy hook refuses unlisted tools and bad paths', () => {
  const root = tempRepo();
  const written: string[] = [];
  const options = { root, allowed: ['Read', 'Edit'], beforeWrite: (f: string) => written.push(f) };
  assert.equal(refusal(options, 'Edit', { file_path: path.join(root, 'a.php') }), undefined);
  assert.deepEqual(written, ['a.php']);
  assert.equal(refusal(options, 'StructuredOutput', {}), undefined);
  assert.match(refusal(options, 'Bash', { command: 'ls' })!, /not available/);
  assert.match(refusal(options, 'Read', { file_path: '.env' })!, /secret/);
});

test('every agent runs locked down', () => {
  const options = agentOptions(loadConfig(), tempRepo(), 'key', {
    agent: 'reviewer', prompt: '', schema: Triage, guidance: '', budgetUsd: 1,
  });
  assert.deepEqual(options.tools, ['Read']);
  assert.equal(options.permissionMode, 'dontAsk');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
});

test('account sign-in passes no API key to the SDK', () => {
  process.env.ANTHROPIC_API_KEY = 'from-shell';
  const call = { agent: 'reviewer' as const, prompt: '', schema: Triage, guidance: '', budgetUsd: 1 };
  const root = tempRepo();
  assert.equal(agentOptions(loadConfig(), root, undefined, call).env!.ANTHROPIC_API_KEY, undefined);
  assert.equal(agentOptions(loadConfig(), root, 'key', call).env!.ANTHROPIC_API_KEY, 'key');
  delete process.env.ANTHROPIC_API_KEY;
});

function commandContext(root: string, yes: boolean, secrets: Record<string, string> = {}): CommandContext & { asked: string[] } {
  const { ui, asked } = fakeUi(yes ? [/Run it/] : []);
  return { root, ui, asked, secrets, policy: { allow: [['node', '-e']], env: { DB_DATABASE: 'app_test' }, secrets: [] }, audit: () => {} };
}

test('listed commands run with a clean environment and redacted output', async () => {
  process.env.ANTHROPIC_API_KEY = 'must-not-leak';
  const ctx = commandContext(tempRepo(), false, { TOKEN: 'super-secret-value' });
  const out = await runCommand(ctx, ['node', '-e', 'console.log(process.env.DB_DATABASE, process.env.TOKEN, process.env.ANTHROPIC_API_KEY)'], 'x');
  assert.match(out, /app_test \[REDACTED\] undefined/);
  assert.equal(ctx.asked.length, 0);
  delete process.env.ANTHROPIC_API_KEY;
});

test('other commands need approval; git is refused', async () => {
  const root = tempRepo();
  const refused = commandContext(root, false);
  assert.match(await runCommand(refused, ['touch', 'made'], 'x'), /refused/);
  assert.equal(existsSync(path.join(root, 'made')), false);
  assert.equal(refused.asked.length, 1);
  assert.match(await runCommand(refused, ['/usr/bin/git', 'push'], 'x'), /Refused/);
  assert.equal(riskOf(['composer', 'require', 'x/y']), 'dependency install');
  assert.equal(riskOf(['php', 'artisan', 'migrate:fresh']), 'database migration');
});

test('a command that changes git state stops the task', async () => {
  const ctx = commandContext(tempRepo(), false);
  const script = "require('child_process').execFileSync('git', ['checkout', '-qb', 'other'])";
  await assert.rejects(runCommand(ctx, ['node', '-e', script], 'x'), GitStateChanged);
});

test('a timeout stops the command', async () => {
  const ctx = { ...commandContext(tempRepo(), false), timeoutMs: 500 };
  assert.match(await runCommand(ctx, ['node', '-e', 'setInterval(()=>{}, 1000)'], 'x'), /Timed out/);
});

test('task changes are kept apart from the user\'s uncommitted work', () => {
  const root = tempRepo({ 'mine.php': 'a\n', 'edited.php': 'a\n' });
  write(root, 'mine.php', 'user change\n');
  const tracker = new ChangeTracker(root, temp());
  tracker.snapshot('edited.php');
  write(root, 'edited.php', 'b\n');
  tracker.snapshot('new.php');
  write(root, 'new.php', 'new\n');
  write(root, 'by-command.php', 'c\n');
  assert.deepEqual(tracker.changedFiles(), ['by-command.php', 'edited.php', 'new.php']);
  const diff = tracker.diff();
  assert.match(diff, /\+b/);
  assert.match(diff, /\+new/);
  assert.doesNotMatch(diff, /user change/);
});

test('temporary tests cannot leave their folder', () => {
  const root = tempRepo();
  assert.equal(writeTempTest(root, 'ATest.php', '<?php'), 'tests/_devora/ATest.php');
  assert.throws(() => writeTempTest(root, '../../src/a.php', 'x'));
});

test('only one session holds the write lock', () => {
  const dir = temp();
  const release = acquireLock(dir, 'a')!;
  assert.ok(release);
  assert.equal(acquireLock(dir, 'b'), undefined);
  release();
  assert.ok(acquireLock(dir, 'b'));
  write(dir, 'lock', JSON.stringify({ pid: 2 ** 22 + 1 }));
  assert.ok(acquireLock(dir, 'c'), 'a lock from a dead process is taken over');
});

test('askAlways asks even for a listed command', async () => {
  const ctx = { ...commandContext(tempRepo(), false), askAlways: true };
  assert.match(await runCommand(ctx, ['node', '-e', '1'], 'x'), /refused/);
  assert.equal(ctx.asked.length, 1);
});
