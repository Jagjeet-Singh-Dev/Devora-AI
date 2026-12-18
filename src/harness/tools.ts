import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ToolName } from '../agents/definitions.js';
import { findText, repoFiles, type RepoIndex } from '../rag/index.js';
import { runCommand, type CommandContext } from './commands.js';
import { checkPath } from './files.js';
import { gitRead } from './git.js';

export interface ToolContext {
  root: string;
  index: RepoIndex;
  /** Absent until the user has confirmed the repo's commands. */
  commands?: CommandContext;
  /** Set when a command changed git state, so the task can be stopped. */
  fatal?: Error;
}

export const TEMP_TESTS = 'tests/_devora';
export const removeTempTests = (root: string) => rmSync(path.join(root, TEMP_TESTS), { recursive: true, force: true });

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value || '(nothing found)' }] });

export async function search(ctx: ToolContext, mode: 'meaning' | 'text' | 'files', query: string): Promise<string> {
  if (mode === 'files') return repoFiles(ctx.root).filter((file) => file.includes(query)).slice(0, 300).join('\n');
  if (mode === 'text') return findText(ctx.root, query).join('\n');
  try {
    const hits = await ctx.index.search(query);
    return hits.map((h) => `${h.path}:${h.start}-${h.end} ${h.symbol}`).join('\n');
  } catch (error) {
    return `Search by meaning is unavailable (${(error as Error).message}). Use mode "text".`;
  }
}

export function writeTempTest(root: string, name: string, content: string): string {
  const relative = checkPath(root, path.join(TEMP_TESTS, name), 'write');
  if (!relative.startsWith(path.normalize(`${TEMP_TESTS}/`))) throw new Error(`Temporary tests must stay in ${TEMP_TESTS}/`);
  mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  writeFileSync(path.join(root, relative), content);
  return relative;
}

export function toolServer(ctx: ToolContext, names: ToolName[]) {
  const all = {
    search_code: tool('search_code',
      'Search the repository. mode "meaning" searches the vector index, "text" finds a literal string with ripgrep, "files" lists paths containing the query.',
      { mode: z.enum(['meaning', 'text', 'files']), query: z.string() },
      async ({ mode, query }) => text(await search(ctx, mode, query))),
    git_read: tool('git_read', 'Read git status, recent log, or the uncommitted diff.',
      { command: z.enum(['status', 'log', 'diff']), path: z.string().optional() },
      async (args) => text(gitRead(ctx.root, args.command, args.path).slice(0, 60_000))),
    run_command: tool('run_command', 'Run a program in the repository, without a shell.',
      { argv: z.array(z.string()).min(1), reason: z.string() },
      async ({ argv, reason }) => {
        if (ctx.fatal) return text('Stopped: the repository needs the user\'s attention.');
        if (!ctx.commands) return text('Commands are not set up for this repository.');
        try {
          return text(await runCommand(ctx.commands, argv, reason));
        } catch (error) {
          ctx.fatal = error as Error;
          return text((error as Error).message);
        }
      }),
    write_temp_test: tool('write_temp_test', `Write a temporary test file under ${TEMP_TESTS}/. It is deleted afterwards.`,
      { name: z.string(), content: z.string() },
      async ({ name, content }) => text(`Wrote ${writeTempTest(ctx.root, name, content)}`)),
  };
  return createSdkMcpServer({ name: 'devora', version: '0.1.0', tools: names.map((name) => all[name] as any) });
}
