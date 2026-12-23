import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBudget } from '../src/guards/budget.js';
import { checkDiffScope } from '../src/guards/diff-scope.js';
import { loadPolicy, validatePolicy } from '../src/guards/policy.js';
import { assertSafePoint, isKillSwitchActive } from '../src/guards/killswitch.js';

async function run(): Promise<void> {
  const policy = await loadPolicy();
  assert.equal(policy.budget.maxRuntimeMinutes, 420);
  assert.throws(() => validatePolicy({ version: 1 }), /invalid_type/);

  assert.deepEqual(checkDiffScope(['target-repo/package.json'], policy), { allowed: true });
  assert.equal(checkDiffScope(['.github/workflows/ci.yml'], policy).allowed, false);
  assert.equal(checkDiffScope(['target-repo/unknown.ts'], policy).allowed, false);
  assert.equal(checkDiffScope(['../package.json'], policy).allowed, false);

  assert.deepEqual(checkBudget({ pullRequests: 1, filesChanged: 2, tokens: 500, runtimeMinutes: 60 }, policy), { allowed: true });
  assert.equal(checkBudget({ pullRequests: 6, filesChanged: 2, tokens: 500, runtimeMinutes: 60 }, policy).allowed, false);
  assert.equal(checkBudget({ pullRequests: -1, filesChanged: 0, tokens: 0, runtimeMinutes: 0 }, policy).allowed, false);

  const directory = await mkdtemp(join(tmpdir(), 'nightwarden-'));
  const stopPath = join(directory, 'STOP');
  try {
    assert.equal(await isKillSwitchActive(stopPath), false);
    await assertSafePoint(stopPath);
    await writeFile(stopPath, 'stop');
    assert.equal(await isKillSwitchActive(stopPath), true);
    await assert.rejects(assertSafePoint(stopPath), /STOP file detected/);
    await assert.rejects(isKillSwitchActive('\0'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  console.log('Guard tests passed: policy, diff scope, budget and killswitch.');
}

await run();
