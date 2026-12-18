import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chunkFile } from '../src/rag/chunk.js';
import type { Embedder } from '../src/rag/embed.js';
import { findText, RepoIndex, repoFiles } from '../src/rag/index.js';
import { temp, tempRepo, write } from './helpers.js';

const PHP = `<?php
class OrderService
{
    public function total(array $items): int
    {
        return array_sum($items);
    }

    public function cancel(int $id): void {}
}
`;

test('PHP is split by method', async () => {
  const symbols = (await chunkFile('a.php', PHP)).map((c) => c.symbol).filter(Boolean);
  assert.deepEqual(symbols, ['OrderService::total', 'OrderService::cancel']);
});

test('index updates only changed files and skips secrets and vendor', async () => {
  const root = tempRepo({ 'src/OrderService.php': PHP, '.env': 'SECRET=1', 'vendor/x/y.php': '<?php' });
  assert.deepEqual(repoFiles(root).sort(), ['README.md', 'src/OrderService.php']);
  assert.equal(findText(root, 'SECRET').length, 0);

  const index = new RepoIndex(root, path.join(temp(), 'index.db'));
  assert.equal((await index.update()).changed, 2);
  assert.equal((await index.update()).changed, 0);
  assert.equal((await index.search('cancel order'))[0]!.symbol, 'OrderService::cancel');

  write(root, 'src/OrderService.php', PHP.replace('cancel', 'refund'));
  rmSync(path.join(root, 'README.md'));
  assert.deepEqual(await index.update(), { changed: 1, removed: 1 });
  assert.equal((await index.search('refund'))[0]!.symbol, 'OrderService::refund');
});

test('vectors are stored, searched, and filled in after Ollama was down', async () => {
  const root = tempRepo({ 'src/OrderService.php': PHP });
  const index = new RepoIndex(root, path.join(temp(), 'index.db'));
  const down: Embedder = async () => { throw new Error('down'); };
  const warnings: string[] = [];
  await index.update({ embed: down, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 1);

  const fake: Embedder = async (texts) => texts.map((t) => [t.includes('array_sum') ? 1 : 0, 1, 0]);
  await index.update({ embed: fake });
  const hits = await index.search('zzz array_sum', fake);
  assert.equal(hits[0]!.symbol, 'OrderService::total');
  write(root, 'src/OrderService.php', '<?php\n');
  await index.update({ embed: fake });
});
