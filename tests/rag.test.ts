import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { verifyCitations } from '../src/harness/citations.js';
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

const fake: Embedder = async (texts) => texts.map((t) => [t.includes('array_sum') ? 1 : 0, 1, 0]);

test('PHP, JS and TS are split by function and class', async () => {
  const symbols = async (file: string, source: string) =>
    [...new Set((await chunkFile(file, source)).map((c) => c.symbol).filter(Boolean))];
  assert.deepEqual(await symbols('a.php', PHP), ['OrderService', 'OrderService::total', 'OrderService::cancel']);
  assert.deepEqual(await symbols('a.ts', 'export class A {\n  run() {}\n}\nexport const go = () => 1;\n'), ['A', 'A::run', 'go']);
  assert.deepEqual(await symbols('a.js', 'function one() {}\n'), ['one']);
});

test('only changed files are re-indexed, and secrets, ignored files and vendor are skipped', async () => {
  const root = tempRepo({
    'src/OrderService.php': PHP, '.env': 'SECRET=1', 'prod.env': 'SECRET=2', 'vendor/x/y.php': '<?php', 'old.log': 'x',
  });
  write(root, '.gitignore', '*.log\n'); // old.log is tracked and now ignored
  assert.deepEqual(repoFiles(root).sort(), ['.gitignore', 'README.md', 'src/OrderService.php']);
  assert.equal(findText(root, 'SECRET').length, 0);
  assert.deepEqual(findText(root, 'array_sum'), ['src/OrderService.php:6:        return array_sum($items);']);

  const index = new RepoIndex(root, path.join(temp(), 'index'), fake);
  assert.equal((await index.update()).indexed.length, 3);
  assert.deepEqual(await index.update(), { indexed: [], removed: [] });

  write(root, 'src/OrderService.php', PHP.replace('cancel', 'refund'));
  rmSync(path.join(root, 'README.md'));
  assert.deepEqual(await index.update(), { indexed: ['src/OrderService.php'], removed: ['README.md'] });
  assert.ok((await index.search('x')).some((h) => h.symbol === 'OrderService::refund'));
});

test('search follows the live file when it changed after indexing', async () => {
  const root = tempRepo({ 'src/OrderService.php': PHP });
  const index = new RepoIndex(root, path.join(temp(), 'index'), fake);
  await index.update();
  write(root, 'src/OrderService.php', PHP.replace('<?php', '<?php\n// one\n// two'));
  const hit = (await index.search('array_sum')).find((h) => h.symbol === 'OrderService::total');
  assert.equal(hit?.start, 6);
});

test('files are retried after Ollama was down', async () => {
  const root = tempRepo();
  let down = true;
  const warnings: string[] = [];
  const index = new RepoIndex(root, path.join(temp(), 'index'), async (texts, kind) => {
    if (down) throw new Error('down');
    return fake(texts, kind);
  });
  assert.deepEqual((await index.update((m) => warnings.push(m))).indexed, []);
  assert.equal(warnings.length, 1);
  down = false;
  assert.deepEqual((await index.update()).indexed, ['README.md']);
});

test('citations that do not match the live file are dropped', () => {
  const root = tempRepo({ 'a.txt': '1\n2\n' });
  const cite = (file: string, lines: string) => ({ path: file, lines, why: 'w' });
  const pack = verifyCitations(root, {
    brief: 'b', relatedCallers: [], conventions: [], unknowns: [],
    files: [cite('a.txt', '1-2'), cite('a.txt', '2-9'), cite('gone.txt', '1')],
  });
  assert.deepEqual(pack.files, [cite('a.txt', '1-2')]);
  assert.equal(pack.unknowns.length, 2);
});
