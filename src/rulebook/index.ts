import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkPath } from '../harness/files.js';

const file = (repoDir: string) => path.join(repoDir, 'rulebook.md');

export const loadRuleBook = (repoDir: string) =>
  existsSync(file(repoDir)) ? readFileSync(file(repoDir), 'utf8') : undefined;

export const saveRuleBook = (repoDir: string, markdown: string) => writeFileSync(file(repoDir), markdown);

/** Rule book and the repo's CLAUDE.md, given to every agent. */
export function guidance(root: string, repoDir: string): string {
  const parts: string[] = [];
  const rules = loadRuleBook(repoDir);
  if (rules) parts.push(`# Rule book\n${rules}`);
  try {
    const relative = checkPath(root, 'CLAUDE.md', 'read');
    parts.push(`# CLAUDE.md of this repository\n${readFileSync(path.join(root, relative), 'utf8')}`);
  } catch {
    // no CLAUDE.md, or it points outside the repo
  }
  return parts.join('\n\n');
}

export const RULEBOOK_REQUEST = `Write the rule book for this repository: framework, structure, naming, patterns, error handling,
database access and test setup. Start with composer.json. Every rule names the file it came from.
Put inconsistent patterns in "questions" instead of choosing one. Keep it under 150 lines.`;
