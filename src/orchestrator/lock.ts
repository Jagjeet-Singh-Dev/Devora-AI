import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One writer per repo. Returns a release function, or undefined when another session holds it. */
export function acquireLock(repoDir: string, sessionId: string): (() => void) | undefined {
  const file = path.join(repoDir, 'lock');
  const content = JSON.stringify({ pid: process.pid, sessionId });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, content, { flag: 'wx' });
      return () => rmSync(file, { force: true });
    } catch {
      let holder: { pid: number };
      try {
        holder = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return undefined;
      }
      if (alive(holder.pid)) return undefined;
      rmSync(file, { force: true }); // left over from a process that ended
    }
  }
  return undefined;
}
