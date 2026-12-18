import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import type { AgentName } from '../agents/definitions.js';
import { AgentFailed, type AgentCall, type RunAgent, type Tokens } from '../agents/runner.js';
import { Summaries } from '../agents/schemas.js';
import { ensureDir, sessionDir, type Config } from '../config.js';
import type { Embedder } from '../rag/embed.js';
import type { RepoIndex, Summarizer } from '../rag/index.js';
import { applicableRules, guidance, loadRules, type RuleFile } from '../rulebook/index.js';
import type { Session, Store } from '../store/db.js';
import type { Ui } from '../ui.js';

export interface Deps {
  config: Config;
  store: Store;
  ui: Ui;
  run: RunAgent;
  root: string;
  repoDir: string;
  repoId: string;
  index: RepoIndex;
  embed?: Embedder;
  secret(scope: string, name: string): string | undefined;
}

export class Stopped extends Error {}

export class Budget {
  spent = 0;
  constructor(public limit: number) {}
  get remaining() {
    return this.limit - this.spent;
  }
}

type CallExtras<T> = Omit<AgentCall<T>, 'agent' | 'prompt' | 'schema' | 'guidance' | 'budgetUsd'>;

/** State of one task: its budget, saved handoffs and agent calls. */
export class Task {
  readonly budget: Budget;
  private step = 0;
  private tokens = 0;
  /** Read once, so a change made while the task runs cannot relax them. */
  readonly rules: RuleFile[];
  /** Files being touched; they decide which module rules the agents get. */
  touched: string[] = [];

  constructor(readonly deps: Deps, readonly session: Session, readonly id: string) {
    this.budget = new Budget(deps.config.budgetUsd);
    this.rules = loadRules(deps.root);
  }

  applicable(): RuleFile[] {
    return applicableRules(this.deps.root, this.rules, this.touched);
  }

  save(name: string, data: unknown): void {
    const dir = ensureDir(path.join(sessionDir(this.session.id), 'artifacts'));
    const body = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    writeFileSync(path.join(dir, `${this.id}-${String(++this.step).padStart(2, '0')}-${name}`), body);
  }

  async approve(kind: string, question: string): Promise<boolean> {
    const ok = await this.deps.ui.confirm(question);
    this.deps.store.audit(this.session.id, kind, question, ok ? 'approved' : 'refused');
    return ok;
  }

  private async ensureBudget(): Promise<void> {
    if (this.budget.remaining > 0.05) return;
    const more = this.deps.config.budgetUsd;
    const ok = await this.approve('budget', `Spent about $${this.budget.spent.toFixed(2)} of $${this.budget.limit}. Allow $${more} more?`);
    if (!ok) throw new Stopped('Budget reached.');
    this.budget.limit += more;
  }

  private showTokens(agent: AgentName, tokens?: Tokens): void {
    if (!tokens) return;
    this.tokens += tokens.input + tokens.output;
    const n = (value: number) => value.toLocaleString('en-US');
    this.deps.ui.info(`${agent} used ${n(tokens.input)} tokens in (${n(tokens.cached)} cached), ${n(tokens.output)} out. Task total: ${n(this.tokens)}.`);
  }

  async call<T>(agent: AgentName, schema: z.ZodType<T>, prompt: string, extras: CallExtras<T> = {}): Promise<T> {
    await this.ensureBudget();
    this.deps.ui.info(`${agent} is working...`);
    // A resumed CORTEX transcript reports earlier turns again; count only the new part.
    const resumed = agent === 'cortex' ? this.session.cortexSession : null;
    const account = (total: number, sessionId?: string) => {
      this.budget.spent += Math.max(0, total - (resumed ? this.session.cortexCost : 0));
      if (agent !== 'cortex' || !sessionId) return;
      this.session.cortexSession = sessionId;
      this.session.cortexCost = total;
      this.deps.store.saveSession(this.session);
    };
    try {
      const result = await this.deps.run({
        ...extras, agent, schema, prompt,
        guidance: guidance(this.deps.root, this.applicable()),
        budgetUsd: this.budget.remaining,
        resume: resumed ?? undefined,
      });
      account(result.totalCostUsd, result.sessionId);
      this.showTokens(agent, result.tokens);
      this.save(`${agent}.json`, result.output);
      return result.output;
    } catch (error) {
      if (error instanceof AgentFailed) {
        account(error.totalCostUsd, error.sessionId);
        this.showTokens(agent, error.tokens);
      }
      throw error;
    }
  }
}

/** Haiku summaries for the index, in batches, within a spending limit. */
export function summarizer(deps: Deps, limitUsd: number, onCost: (usd: number) => void = () => {}): Summarizer {
  let spent = 0;
  return async (chunks) => {
    const out: string[] = [];
    for (let i = 0; i < chunks.length; i += 20) {
      if (spent >= limitUsd) break;
      const batch = chunks.slice(i, i + 20);
      const prompt = batch.map((c, n) => `### Chunk ${n + 1}: ${c.path} ${c.symbol}\n${c.text.slice(0, 4000)}`).join('\n\n');
      const result = await deps.run({ agent: 'indexer', prompt, schema: Summaries, guidance: '', budgetUsd: limitUsd - spent });
      spent += result.totalCostUsd;
      onCost(result.totalCostUsd);
      out.push(...batch.map((_, n) => result.output.summaries[n] ?? ''));
    }
    return out;
  };
}
