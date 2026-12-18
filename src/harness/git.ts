import { execFileSync } from 'node:child_process';
import { isSecretPath } from './files.js';

export function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

export const repoRoot = (cwd: string) => git(cwd, ['rev-parse', '--show-toplevel']).trim();

export function currentBranch(root: string): string {
  return git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

/** Branch, commit and refs. Anything that changes these without approval stops the task. */
export function refState(root: string): string {
  const head = git(root, ['rev-parse', '--symbolic-full-name', 'HEAD']);
  return head + git(root, ['for-each-ref', '--format=%(refname) %(objectname)']);
}

/** Paths with uncommitted changes, including untracked files. */
export function dirtyFiles(root: string): string[] {
  const entries = git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']).split('\0');
  return entries.filter(Boolean).map((line) => line.slice(3));
}

const EXCLUDE_SECRETS = ['.env*', '*.env', '*.ppk', '*.pem', '*.key', '*.p12', '*.pfx', 'auth.json', 'credentials*', 'secrets.*', 'wp-config.php']
  .map((pattern) => `:(exclude,glob)**/${pattern}`);

export function gitRead(root: string, command: 'status' | 'log' | 'diff', file?: string): string {
  if (file && isSecretPath(file)) throw new Error('secret file');
  const scope = ['--', file ?? '.', ...EXCLUDE_SECRETS];
  if (command === 'status') return git(root, ['status', '--short', ...scope]);
  if (command === 'log') return git(root, ['log', '-30', '--oneline', '--stat', ...scope]);
  return git(root, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', ...scope]);
}

export function commit(root: string, files: string[], message: string): void {
  git(root, ['add', '-A', '--', ...files]);
  git(root, ['commit', '-m', message, '--', ...files]);
}

export function remoteFor(root: string, branch: string): string {
  try {
    return git(root, ['config', `branch.${branch}.remote`]).trim();
  } catch {
    return 'origin';
  }
}

export function push(root: string, branch: string): void {
  git(root, ['push', '-u', remoteFor(root, branch), branch]);
}

export function createPr(root: string, title: string, body: string): string {
  return execFileSync('gh', ['pr', 'create', '--title', title, '--body', body], { cwd: root, encoding: 'utf8' }).trim();
}

export function isIgnored(root: string, file: string): boolean {
  try {
    git(root, ['check-ignore', '-q', '--', file]);
    return true;
  } catch {
    return false;
  }
}
