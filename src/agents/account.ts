import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { claudeDir, ensureDir } from '../config.js';

/** The unmodified Claude Code program that ships with the Agent SDK. */
function claudeBinary(): string {
  const require = createRequire(import.meta.url);
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const name of [base, `${base}-musl`]) {
    try {
      return require.resolve(`${name}/claude`);
    } catch {
      // try the next build
    }
  }
  throw new Error('The Claude Code program is missing. Run npm install again.');
}

function accountEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: ensureDir(claudeDir()) };
  // These would take priority over the account sign-in.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

/** Sign-in happens in Anthropic's own flow; Devora never handles the password or token. */
export function accountLogin(): void {
  const result = spawnSync(claudeBinary(), ['auth', 'login', '--claudeai'], { env: accountEnv(), stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Sign-in did not complete.');
}

export function accountLogout(): void {
  spawnSync(claudeBinary(), ['auth', 'logout'], { env: accountEnv(), stdio: 'inherit' });
}

export function signedIn(): boolean {
  try {
    const out = execFileSync(claudeBinary(), ['auth', 'status'], { env: accountEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(out).loggedIn === true;
  } catch {
    return false;
  }
}
