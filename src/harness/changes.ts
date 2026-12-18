import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { dirtyFiles, git } from './git.js';
import { isSecretPath } from './files.js';

/** Tracks what one task changed, separately from the user's own uncommitted work. */
export class ChangeTracker {
  private before = new Map<string, boolean>(); // path -> existed before the task
  readonly dirtyAtStart: Set<string>;

  constructor(private root: string, private baseline: string) {
    this.dirtyAtStart = new Set(dirtyFiles(root));
  }

  /** Call before the first write to a file. */
  snapshot(file: string): void {
    if (this.before.has(file)) return;
    const source = path.join(this.root, file);
    const existed = existsSync(source);
    if (existed) {
      mkdirSync(path.dirname(path.join(this.baseline, file)), { recursive: true });
      copyFileSync(source, path.join(this.baseline, file));
    }
    this.before.set(file, existed);
  }

  private differs(file: string): boolean {
    const current = path.join(this.root, file);
    const existed = this.before.get(file)!;
    if (existed !== existsSync(current)) return true;
    return existed && !readFileSync(current).equals(readFileSync(path.join(this.baseline, file)));
  }

  /** Files edited by the agent, plus files that commands made dirty. */
  changedFiles(): string[] {
    const edited = [...this.before.keys()].filter((file) => this.differs(file));
    const byCommands = dirtyFiles(this.root).filter((file) => !this.dirtyAtStart.has(file) && !this.before.has(file));
    return [...new Set([...edited, ...byCommands])].filter((file) => !file.startsWith('tests/_devora/')).sort();
  }

  diff(): string {
    return this.changedFiles().map((file) => {
      if (isSecretPath(file)) return `# ${file} changed (secret file, content hidden)\n`;
      if (!this.before.has(file)) {
        const tracked = git(this.root, ['ls-files', '--', file]).trim();
        return tracked ? git(this.root, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', file])
          : noIndexDiff(this.root, '/dev/null', file);
      }
      const old = this.before.get(file) ? path.join(this.baseline, file) : '/dev/null';
      const now = existsSync(path.join(this.root, file)) ? file : '/dev/null';
      return `# ${file}\n${noIndexDiff(this.root, old, now)}`;
    }).join('');
  }
}

function noIndexDiff(cwd: string, from: string, to: string): string {
  try {
    return execFileSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', from, to], { cwd, encoding: 'utf8' });
  } catch (error) {
    // git exits 1 when the files differ
    return (error as { stdout?: string }).stdout ?? '';
  }
}
