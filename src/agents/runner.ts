import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { claudeDir, type Config } from '../config.js';
import { policyHook } from '../harness/policy.js';
import { toolServer, type ToolContext } from '../harness/tools.js';
import { AGENTS, systemPrompt, type AgentName } from './definitions.js';

export interface AgentCall<T> {
  agent: AgentName;
  prompt: string;
  schema: z.ZodType<T>;
  guidance: string;
  budgetUsd: number;
  tools?: ToolContext;
  beforeWrite?: (file: string) => void;
  resume?: string;
}

export interface Tokens {
  input: number;
  /** Part of `input` that was read from the prompt cache. */
  cached: number;
  output: number;
}

export interface AgentResult<T> {
  tokens?: Tokens;
  output: T;
  /** Total reported by the SDK. For a resumed session it includes earlier turns. */
  totalCostUsd: number;
  sessionId: string;
}

export class AgentFailed extends Error {
  constructor(message: string, readonly totalCostUsd: number, readonly sessionId?: string, readonly tokens?: Tokens) {
    super(message);
  }
}

export type RunAgent = <T>(call: AgentCall<T>) => Promise<AgentResult<T>>;

/** `key` is absent when the user is signed in with a Claude account. */
export function agentOptions<T>(config: Config, root: string, key: string | undefined, call: AgentCall<T>): Options {
  const spec = AGENTS[call.agent];
  const names = call.tools ? spec.tools : [];
  const allowed = [...spec.builtins, ...names.map((name) => `mcp__devora__${name}`)];
  const { $schema, ...schema } = z.toJSONSchema(call.schema) as Record<string, unknown>;

  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: claudeDir(),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // Command approvals wait for the user inside a tool call.
    MCP_TOOL_TIMEOUT: String(60 * 60_000),
  };
  if (key) env.ANTHROPIC_API_KEY = key;
  for (const name of ['PATH', 'HOME', 'LANG', 'TERM', 'USER', 'HTTPS_PROXY', 'NO_PROXY']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }

  return {
    cwd: root,
    env,
    model: config.models[spec.model],
    systemPrompt: systemPrompt(call.agent, call.guidance),
    tools: spec.builtins,
    allowedTools: allowed,
    mcpServers: names.length ? { devora: toolServer(call.tools!, names) } : {},
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: 'dontAsk',
    hooks: {
      PreToolUse: [{ hooks: [policyHook({ root, allowed, beforeWrite: call.beforeWrite })], onFailure: 'block' }],
    },
    outputFormat: { type: 'json_schema', schema },
    maxTurns: config.maxTurns,
    maxBudgetUsd: call.budgetUsd,
    resume: call.resume,
  };
}

export const sdkRunner = (config: Config, root: string, key: string | undefined): RunAgent => async <T>(call: AgentCall<T>) => {
  let cost = 0;
  let tokens: Tokens | undefined;
  let sessionId: string | undefined;
  let output: unknown;
  let failure: string | undefined;
  try {
    for await (const message of query({ prompt: call.prompt, options: agentOptions(config, root, key, call) })) {
      if (message.type !== 'result') continue;
      cost = message.total_cost_usd;
      sessionId = message.session_id;
      const { usage } = message;
      const cached = usage.cache_read_input_tokens ?? 0;
      const input = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + cached;
      tokens = { input, cached, output: usage.output_tokens };
      if (message.subtype === 'success' && !message.is_error) output = message.structured_output;
      else failure = message.subtype;
    }
  } catch (error) {
    // A single-shot query throws after yielding an error result.
    failure ??= (error as Error).message;
  }
  const parsed = call.schema.safeParse(output);
  if (failure || !parsed.success) {
    throw new AgentFailed(`${call.agent} failed: ${failure ?? 'invalid output'}`, cost, sessionId, tokens);
  }
  return { output: parsed.data, totalCostUsd: cost, sessionId: sessionId!, tokens };
};
