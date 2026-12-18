import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPath } from '../src/harness/files.js';
import { applicableRules, findModules, loadRules, renderRuleFile, writeRuleFile } from '../src/rulebook/index.js';
import { tempRepo } from './helpers.js';

test('global rules always apply, module rules only to matching files', () => {
  const root = tempRepo();
  writeRuleFile(root, '.devora/rules/global.md', renderRuleFile('Global', ['**'], [{ name: 'g', rule: 'r' }]));
  writeRuleFile(root, '.devora/rules/app-billing.md', renderRuleFile('Billing', ['app/Billing/**'], [{ name: 'b', rule: 'r' }]));
  const names = (files: string[]) => applicableRules(root, loadRules(root), files).flatMap((r) => r.rules);
  assert.deepEqual(names([]), ['g']);
  assert.deepEqual(names(['app/Billing/Sub/A.php']), ['b', 'g']);
  assert.deepEqual(names(['app/Users/A.php']), ['g']);
});

test('modules are subfolders of app/ and src/, and examples in comments are not rules', () => {
  assert.deepEqual(findModules(['app/Billing/A.php', 'app/x.php', 'public/a/b.php']).map((m) => m.folder), ['app/Billing']);
  const root = tempRepo();
  writeRuleFile(root, '.devora/rules/global.md', renderRuleFile('Global', ['**'], []));
  assert.deepEqual(loadRules(root)[0]!.rules, []);
});

test('agents cannot write rules', () => {
  assert.throws(() => checkPath(tempRepo(), '.devora/rules/global.md', 'write'), /never writable/);
});
