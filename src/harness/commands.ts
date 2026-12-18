import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Ui } from '../ui.js';
import { refState } from './git.js';
import { redact } from './redact.js';

export interface CommandPolicy {
  /** Argument prefixes that run without asking. */
  allow: string[][];
  /** Plain variables for commands, such as the test database name. */
  env: Record<string, string>;
  /** Names of vault secrets passed to commands. */
  secrets: string[];
}

const file = (repoDir: string) => path.join(repoDir, 'commands.json');

export function loadPolicy(repoDir: string): CommandPolicy | undefined {
  return existsSync(file(repoDir)) ? JSON.parse(readFileSync(file(repoDir), 'utf8')) : undefined;
}

export function savePolicy(repoDir: string, policy: CommandPolicy): void {
  writeFileSync(file(repoDir), JSON.stringify(policy, null, 2));
}

export type Risk = 'dependency install' | 'network access' | 'delete' | 'database migration';

export function riskOf(argv: string[]): Risk | undefined {
  const line = argv.join(' ').toLowerCase();
  if (/\b(composer|npm|pnpm|yarn|pip|apt|apt-get)\b.*\b(install|require|update|add|remove|i|ci)\b/.test(line)) return 'dependency install';
  if (/\b(curl|wget|ssh|scp|rsync|nc|ftp|telnet)\b/.test(line)) return 'network access';
  if (/\b(rm|rmdir|unlink|shred|truncate|drop)\b|-delete\b/.test(line)) return 'delete';
  if (/migrat|db:(seed|wipe)|schema:(drop|update)/.test(line)) return 'database migration';
  return undefined;
}

export const isAllowed = (argv: string[], policy: CommandPolicy) =>
  !riskOf(argv) && policy.allow.some((prefix) => prefix.every((part, i) => argv[i] === part));

export interface CommandContext {
  root: string;
  policy: CommandPolicy;
  secrets: Record<string, string>;
  ui: Ui;
  /** Ask for every command, including listed ones. */
  askAlways?: boolean;
  audit(detail: string, decision: string): void;
  log?(command: string, output: string): void;
  timeoutMs?: number;
}

export class GitStateChanged extends Error {}

/** Runs one program without a shell, with a clean environment. */
export async function runCommand(ctx: CommandContext, argv: string[], reason: string): Promise<string> {
  const [program, ...args] = argv;
  if (!program) return 'No command given.';
  if (['git', 'gh'].includes(path.basename(program))) {
    return 'Refused: git and gh are not available here. Use git_read; commits and pushes are done by Devora.';
  }
  const line = JSON.stringify(argv);
  if (ctx.askAlways || !isAllowed(argv, ctx.policy)) {
    const risk = riskOf(argv);
    ctx.ui.show(risk ? `Command needs approval (${risk})` : 'Command needs approval', `${line}\nReason: ${reason}`);
    const ok = await ctx.ui.confirm('Run it?');
    ctx.audit(line, ok ? 'approved' : 'refused');
    if (!ok) return 'The user refused this command.';
  } else {
    ctx.audit(line, 'listed');
  }

  const env: Record<string, string> = { ...ctx.policy.env, ...ctx.secrets };
  for (const name of ['PATH', 'HOME', 'LANG', 'TERM', 'USER']) {
    const value = process.env[name];
    if (value) env[name] ??= value;
  }

  const before = refState(ctx.root);
  const result = redact(await execute(program, args, ctx.root, env, ctx.timeoutMs ?? 5 * 60_000), Object.values(ctx.secrets));
  ctx.log?.(line, result);
  if (refState(ctx.root) !== before) {
    ctx.audit(line, 'git state changed');
    throw new GitStateChanged(`The command ${line} changed the branch, commit or refs. Check the repository.`);
  }
  return result;
}

function execute(program: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    // A separate process group, so a timeout also stops what the command started.
    const child = spawn(program, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-60_000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve(`Could not start: ${error.message}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(`${timedOut ? 'Timed out' : `Exit code ${code}`}\n${output}`);
    });
  });
}
