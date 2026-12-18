import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { checkPath } from './files.js';

export interface PolicyOptions {
  root: string;
  /** Every tool this agent may call. */
  allowed: string[];
  beforeWrite?: (relativePath: string) => void;
}

/** Returns why a tool call is refused, or undefined when it may run. */
export function refusal(options: PolicyOptions, tool: string, input: unknown): string | undefined {
  // Added by the SDK to return structured output.
  if (tool === 'StructuredOutput') return undefined;
  if (!options.allowed.includes(tool)) return `${tool} is not available to this agent`;
  if (tool !== 'Read' && tool !== 'Edit' && tool !== 'Write') return undefined;
  const target = (input as { file_path?: unknown }).file_path;
  if (typeof target !== 'string') return 'file_path is required';
  try {
    const relative = checkPath(options.root, target, tool === 'Read' ? 'read' : 'write');
    if (tool !== 'Read') options.beforeWrite?.(relative);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** The single gate for every tool call, including ones that are pre-approved. */
export const policyHook = (options: PolicyOptions): HookCallback => async (input) => {
  if (input.hook_event_name !== 'PreToolUse') return {};
  const reason = refusal(options, input.tool_name, input.tool_input);
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: reason ? 'deny' : 'allow',
      permissionDecisionReason: reason,
    },
  };
};
