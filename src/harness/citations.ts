import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ContextPack } from '../agents/schemas.js';
import { checkPath } from './files.js';

/** Why a cited file and line range does not match the live file, or undefined when it does. */
function mismatch(root: string, file: string, lines: string): string | undefined {
  const range = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(lines);
  if (!range) return 'no usable line range';
  const [start, end] = [Number(range[1]), Number(range[2] ?? range[1])];
  try {
    const relative = checkPath(root, file, 'read');
    const length = readFileSync(path.join(root, relative), 'utf8').replace(/\n$/, '').split('\n').length;
    return start >= 1 && start <= end && end <= length ? undefined : `the file has ${length} lines`;
  } catch {
    return 'the file cannot be read';
  }
}

/** Removes citations the live files do not support, and says so in the unknowns. */
export function verifyCitations(root: string, pack: ContextPack): ContextPack {
  const unknowns = [...pack.unknowns];
  const files = pack.files.filter((f) => {
    const reason = mismatch(root, f.path, f.lines);
    if (reason) unknowns.push({ question: `Dropped citation ${f.path}:${f.lines}: ${reason}.`, blocking: false });
    return !reason;
  });
  return { ...pack, files, unknowns };
}
