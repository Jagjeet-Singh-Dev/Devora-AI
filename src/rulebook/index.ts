import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkPath } from '../harness/files.js';

/** Rules live in the target repo. Agents can read this folder but never write to it. */
export const RULES_DIR = '.devora/rules';
export const GLOBAL_FILE = `${RULES_DIR}/global.md`;
/** Folders whose direct subfolders are modules. */
const MODULE_ROOTS = ['app', 'src'];

export interface RuleFile {
  file: string;
  /** Globs, relative to the repo root. */
  paths: string[];
  /** Each `## name` heading is one rule. */
  rules: string[];
  body: string;
}

const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Front matter holds `paths:`, as a `- glob` list or as `[a, b]`. */
export function parseRuleFile(file: string, source: string): RuleFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  const head = match?.[1] ?? '';
  const body = (match?.[2] ?? source).trim();
  const paths: string[] = [];
  let listing = false;
  for (const line of head.split(/\r?\n/)) {
    const key = /^paths:\s*(.*)$/.exec(line);
    if (key) {
      const inline = key[1]!.trim().replace(/^\[|\]$/g, '');
      // A comma inside {a,b} belongs to the glob.
      paths.push(...inline.split(/,(?![^{]*\})/).map(unquote).filter(Boolean));
      listing = !inline;
    } else if (listing && /^\s*-\s+/.test(line)) paths.push(unquote(line.replace(/^\s*-\s+/, '')));
    else if (line.trim()) listing = false;
  }
  // Examples in HTML comments are not rules.
  const visible = body.replace(/<!--[\s\S]*?-->/g, '');
  const rules = [...visible.matchAll(/^##\s+(.+?)\s*$/gm)].map((heading) => heading[1]!);
  return { file, paths, rules, body };
}

export function loadRules(root: string): RuleFile[] {
  const dir = path.join(root, RULES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.md')).sort().flatMap((name) => {
    const file = `${RULES_DIR}/${name}`;
    try {
      checkPath(root, file, 'read');
    } catch {
      return []; // points outside the repo or at a secret file
    }
    return [parseRuleFile(file, readFileSync(path.join(root, file), 'utf8'))];
  });
}

/** The global file always applies; a module file applies when one of the files matches its paths. */
export function applicableRules(root: string, rules: RuleFile[], files: string[]): RuleFile[] {
  const relative = files.map((file) => path.relative(root, path.resolve(root, file)));
  return rules.filter((rule) =>
    rule.file === GLOBAL_FILE || relative.some((file) => rule.paths.some((glob) => path.matchesGlob(file, glob))));
}

/** The applicable rules and the repo's CLAUDE.md, given to an agent. */
export function guidance(root: string, rules: RuleFile[]): string {
  const parts = rules.filter((rule) => rule.rules.length || rule.body)
    .map((rule) => `# Rules from ${rule.file} (applies to ${rule.paths.join(', ') || 'all files'})\n${rule.body}`);
  try {
    const relative = checkPath(root, 'CLAUDE.md', 'read');
    parts.push(`# CLAUDE.md of this repository\n${readFileSync(path.join(root, relative), 'utf8')}`);
  } catch {
    // no CLAUDE.md, or it points outside the repo
  }
  return parts.join('\n\n');
}

export interface Module {
  folder: string;
  file: string;
}

/** Direct subfolders of app/ and src/ that hold repo files. */
export function findModules(files: string[]): Module[] {
  const folders = new Set<string>();
  for (const file of files) {
    const [top, sub, ...rest] = file.split('/');
    if (rest.length && MODULE_ROOTS.includes(top!)) folders.add(`${top}/${sub}`);
  }
  return [...folders].sort().map((folder) => ({
    folder,
    file: `${RULES_DIR}/${folder.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`,
  }));
}

export interface Rule {
  name: string;
  rule: string;
}

export function renderRuleFile(title: string, paths: string[], rules: Rule[]): string {
  const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
  const body = rules.length
    ? rules.map((r) => `## ${oneLine(r.name)}\n${r.rule.trim()}`).join('\n\n')
    : '<!-- One rule per heading:\n## rule-name\nWhat must or must not be done.\n-->';
  return `---\npaths:\n${paths.map((p) => `  - "${p}"`).join('\n')}\n---\n# ${title}\n\n${body}\n`;
}

function insideRepo(root: string, file: string): string {
  // Read mode: writing into .devora/ is closed to agents, but links must still not escape.
  checkPath(root, file, 'read');
  return path.join(root, file);
}

export function writeRuleFile(root: string, file: string, content: string): void {
  const target = insideRepo(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** Adds an approved rule to the global file. */
export function addGlobalRule(root: string, rule: Rule): void {
  const target = insideRepo(root, GLOBAL_FILE);
  if (!existsSync(target)) return writeRuleFile(root, GLOBAL_FILE, renderRuleFile('Global rules', ['**'], [rule]));
  writeFileSync(target, `${readFileSync(target, 'utf8').trimEnd()}\n\n## ${rule.name}\n${rule.rule}\n`);
}

export const DRAFT_REQUEST = `Draft the rules for this repository. Read composer.json first, then the code.
"global" holds rules for the whole repository: framework, naming, error handling, database access, test setup.
"modules" holds rules specific to one folder; use the folder names listed below exactly.
Each rule has a short unique kebab-case name and says what must or must not be done, so that a reviewer
can tell whether a change breaks it. End it with "(from <file>)", the file it came from.
Only write rules the code really follows. Put inconsistent patterns in "questions" instead of choosing one.
Keep each file under 60 lines.`;
