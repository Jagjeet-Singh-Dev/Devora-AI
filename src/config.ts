import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface Config {
  /** 'account' uses a Claude subscription signed in with `devora login`. */
  auth: 'api-key' | 'account';
  models: { opus: string; sonnet: string; haiku: string };
  budgetUsd: number;
  indexBudgetUsd: number;
  maxTurns: number;
  fixRounds: number;
  embeddingModel: string;
  ollamaUrl: string;
}

const DEFAULTS: Config = {
  auth: 'api-key',
  models: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' },
  budgetUsd: 5,
  indexBudgetUsd: 5,
  maxTurns: 60,
  fixRounds: 2,
  embeddingModel: 'nomic-embed-text',
  ollamaUrl: 'http://localhost:11434',
};

export const devoraHome = () => process.env.DEVORA_HOME ?? path.join(homedir(), '.devora');

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function loadConfig(): Config {
  const file = path.join(ensureDir(devoraHome()), 'config.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(DEFAULTS, null, 2));
  return { ...DEFAULTS, ...JSON.parse(readFileSync(file, 'utf8')) };
}

export const repoId = (root: string) =>
  `${path.basename(root)}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;

export const repoDir = (root: string) => ensureDir(path.join(devoraHome(), 'repos', repoId(root)));
export const sessionDir = (id: string) => ensureDir(path.join(devoraHome(), 'sessions', id));

/** Where the SDK keeps transcripts and, after `devora login`, the account sign-in. */
export const claudeDir = () => path.join(devoraHome(), 'claude');

export function saveConfig(changes: Partial<Config>): void {
  const config = { ...loadConfig(), ...changes };
  writeFileSync(path.join(devoraHome(), 'config.json'), JSON.stringify(config, null, 2));
}
