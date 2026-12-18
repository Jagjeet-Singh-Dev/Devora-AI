import { execFileSync } from 'node:child_process';
import type { Config } from '../config.js';
import { apiKey, getSecret } from '../vault/index.js';

async function check(name: string, run: () => unknown): Promise<boolean> {
  try {
    await run();
    console.log(`ok    ${name}`);
    return true;
  } catch (error) {
    console.log(`FAIL  ${name}: ${(error as Error).message.split('\n')[0]}`);
    return false;
  }
}

export async function doctor(config: Config): Promise<boolean> {
  const results = [
    await check('git', () => execFileSync('git', ['--version'], { stdio: 'ignore' })),
    await check('gh, logged in', () => execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' })),
    await check('php', () => execFileSync('php', ['-v'], { stdio: 'ignore' })),
    await check('OS keyring', () => getSecret('global', 'doctor')),
    await check('Anthropic API key', () => {
      if (!apiKey()) throw new Error('run: devora vault set ANTHROPIC_API_KEY --global');
    }),
    await check(`Ollama with ${config.embeddingModel}`, async () => {
      const response = await fetch(`${config.ollamaUrl}/api/tags`);
      const { models } = (await response.json()) as { models: { name: string }[] };
      if (!models.some((m) => m.name.startsWith(config.embeddingModel))) throw new Error(`run: ollama pull ${config.embeddingModel}`);
    }),
  ];
  return results.every(Boolean);
}
