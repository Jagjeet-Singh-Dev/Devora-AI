import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Ui } from '../src/ui.js';

export const temp = () => mkdtempSync(path.join(tmpdir(), 'devora-test-'));

export function write(root: string, file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

export const gitIn = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

export function tempRepo(files: Record<string, string> = {}): string {
  const root = temp();
  gitIn(root, 'init', '-q', '-b', 'main');
  gitIn(root, 'config', 'user.email', 'test@example.com');
  gitIn(root, 'config', 'user.name', 'Test');
  for (const [file, content] of Object.entries({ 'README.md': 'demo\n', ...files })) write(root, file, content);
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'start');
  return root;
}

/** Answers confirmations by matching the question; everything unmatched is refused. */
export function fakeUi(yes: RegExp[] = [], choices: string[] = []) {
  const asked: string[] = [];
  const ui: Ui = {
    info: () => {},
    show: () => {},
    confirm: async (question) => {
      asked.push(question);
      return yes.some((re) => re.test(question));
    },
    select: async (question, options) => {
      asked.push(question);
      return (choices.shift() ?? options.at(-1)!.value) as any;
    },
    text: async () => '',
  };
  return { ui, asked };
}
